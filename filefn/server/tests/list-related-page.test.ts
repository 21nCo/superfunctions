import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import type { Adapter } from '@superfunctions/db';
import type { FileProviderContext } from '@superfunctions/files';
import { describe, expect, it } from 'vitest';
import { getSchemaMap, type FileRecord } from '../src/index.js';
import { createFileService } from '../src/files/service.js';
import { createEventEmitter } from '../src/events.js';

// FILE-99: with related paging declared and served by the adapter, the
// built-in list rules run in one bounded store read per page.

const NAMESPACE = 'filefn';
const BASE_MS = Date.parse('2026-03-20T00:00:00.000Z');

const alice: FileProviderContext = { principalId: 'user_alice', tenantId: 'org_a' };
const guest: FileProviderContext = { principalId: 'anonymous', tenantId: 'org_a' };

function at(seconds: number): string {
  return new Date(BASE_MS + seconds * 1000).toISOString();
}

function fileRow(input: Partial<FileRecord> & Pick<FileRecord, 'fileId' | 'ownerId' | 'updatedAt'>): FileRecord {
  return {
    currentVersionId: `ver_${input.fileId}`,
    tenantId: 'org_a',
    visibility: 'private',
    policy: 'docs',
    mimeType: 'text/plain',
    size: 1,
    name: `${input.fileId}.txt`,
    metadata: {},
    createdAt: input.updatedAt,
    ...input,
  };
}

function grant(fileId: string, holder: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    permissionId: `perm_${fileId}_${Object.values(holder).join('_')}`,
    fileId,
    canRead: true,
    canWrite: false,
    canDelete: false,
    canShare: false,
    createdAt: at(0),
    ...holder,
    ...extra,
  };
}

/** A memory adapter, with related paging declared or not, that counts the reads of `files` and the related-page calls. */
function countingDb(relatedPaging = true) {
  const inner = memoryAdapter({ adapterSchema: getSchemaMap({ relatedPaging }) });
  const counts = { relatedPage: 0, fileFindMany: 0, fileRows: 0 };
  const db = new Proxy(inner, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property === 'findRelatedPage' && typeof value === 'function') {
        return async (...args: unknown[]) => {
          counts.relatedPage += 1;
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      }
      if (property === 'findMany') {
        return async (params: { model: string }) => {
          const rows = await (value as (p: unknown) => Promise<unknown[]>).call(target, params);
          if (params.model === 'files') {
            counts.fileFindMany += 1;
            counts.fileRows += rows.length;
          }
          return rows;
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Adapter;
  return { db, counts };
}

async function seed(db: Adapter, files: FileRecord[], grants: Record<string, unknown>[] = []) {
  if (files.length > 0) await db.createMany({ model: 'files', data: files, namespace: NAMESPACE });
  if (grants.length > 0) await db.createMany({ model: 'filePermissions', data: grants, namespace: NAMESPACE });
}

function service(db: Adapter, options: { listScanLimit?: number } = {}) {
  return createFileService({
    db,
    storage: { capabilities: { signedDownloadUrls: true } } as any,
    events: createEventEmitter(),
    namespace: NAMESPACE,
    ...options,
  });
}

async function pagesOf(files: ReturnType<typeof service>, ctx: FileProviderContext, limit: number, cursor?: string) {
  const pages: string[][] = [];
  do {
    const page = await files.listFiles(ctx, { limit, cursor });
    pages.push(page.files.map((file) => file.fileId));
    cursor = page.nextCursor;
  } while (cursor && pages.length < 200);
  expect(cursor).toBeUndefined();
  return pages;
}

/** Alice's files by each built-in rule, with files of others she must not see, newest first. */
function mixedStore(): { files: FileRecord[]; grants: Record<string, unknown>[]; listed: string[] } {
  const files = [
    fileRow({ fileId: 'file_own_new', ownerId: 'user_alice', updatedAt: at(50) }),
    fileRow({ fileId: 'file_other_private', ownerId: 'user_bob', updatedAt: at(49) }),
    fileRow({ fileId: 'file_public', ownerId: 'user_bob', visibility: 'public', updatedAt: at(40) }),
    fileRow({ fileId: 'file_shared', ownerId: 'user_bob', visibility: 'shared', updatedAt: at(30) }),
    fileRow({ fileId: 'file_user_grant', ownerId: 'user_bob', updatedAt: at(20) }),
    fileRow({ fileId: 'file_tenant_grant', ownerId: 'user_bob', updatedAt: at(20) }),
    fileRow({ fileId: 'file_expired_grant', ownerId: 'user_bob', updatedAt: at(19) }),
    fileRow({ fileId: 'file_future_grant', ownerId: 'user_bob', updatedAt: at(18) }),
    fileRow({ fileId: 'file_write_only', ownerId: 'user_bob', updatedAt: at(17) }),
    fileRow({ fileId: 'file_other_tenant_public', ownerId: 'user_bob', tenantId: 'org_b', visibility: 'public', updatedAt: at(16) }),
    fileRow({ fileId: 'file_other_tenant_own', ownerId: 'user_alice', tenantId: 'org_b', updatedAt: at(15) }),
    fileRow({ fileId: 'file_own_old', ownerId: 'user_alice', updatedAt: at(1) }),
  ];
  const grants = [
    grant('file_user_grant', { userId: 'user_alice' }),
    grant('file_tenant_grant', { tenantId: 'org_a' }),
    grant('file_expired_grant', { userId: 'user_alice' }, { expiresAt: at(-3600 * 24 * 365 * 10) }),
    grant('file_future_grant', { userId: 'user_alice' }, { expiresAt: '2099-01-01T00:00:00.000Z' }),
    grant('file_write_only', { userId: 'user_alice' }, { canRead: false, canWrite: true }),
    grant('file_public', { userId: 'user_carol' }),
  ];
  const listed = [
    'file_own_new', 'file_public', 'file_shared', 'file_tenant_grant', 'file_user_grant', 'file_future_grant', 'file_own_old',
  ];
  return { files, grants, listed };
}

describe('listFiles through related paging (FILE-99)', () => {
  it('lists the same files in the same order as the portable reads, across pages and cursors', async () => {
    const { files, grants, listed } = mixedStore();
    const related = countingDb(true);
    const portable = countingDb(false);
    await seed(related.db, files, grants);
    await seed(portable.db, files, grants);

    for (const limit of [1, 2, 3, 20]) {
      const viaRelated = await pagesOf(service(related.db), alice, limit);
      const viaPortable = await pagesOf(service(portable.db), alice, limit);
      expect(viaRelated).toEqual(viaPortable);
      expect(viaRelated.flat()).toEqual(listed);
    }
    expect(related.counts.relatedPage).toBeGreaterThan(0);
    expect(related.counts.fileFindMany).toBe(0);
    expect(portable.counts.relatedPage).toBe(0);
  });

  it('resumes from a tuple cursor and from a legacy file ID cursor', async () => {
    const { files, grants, listed } = mixedStore();
    const { db } = countingDb();
    await seed(db, files, grants);
    const svc = service(db);

    const first = await svc.listFiles(alice, { limit: 2 });
    expect(first.files.map((file) => file.fileId)).toEqual(listed.slice(0, 2));
    for (const cursor of [first.nextCursor, 'file_public']) {
      const next = await svc.listFiles(alice, { cursor, limit: 20 });
      expect(next.files.map((file) => file.fileId)).toEqual(listed.slice(2));
      expect(next.nextCursor).toBeUndefined();
    }
    // A bare ID of a file she cannot list starts from the top.
    const unlisted = await svc.listFiles(alice, { cursor: 'file_other_private', limit: 20 });
    expect(unlisted.files.map((file) => file.fileId)).toEqual(listed);
  });

  it('lists only the public files of their tenant to a guest', async () => {
    const { files, grants } = mixedStore();
    const { db } = countingDb();
    await seed(db, files, grants);
    const page = await service(db).listFiles(guest, { limit: 20 });
    expect(page.files.map((file) => file.fileId)).toEqual(['file_public']);
  });

  it('reads one page, not the store: 20 files among 10,000 rows of others, and 9,000 grants', async () => {
    const { db, counts } = countingDb();
    const files: FileRecord[] = [];
    for (let i = 0; i < 20; i += 1) {
      files.push(fileRow({ fileId: `file_alice_${i}`, ownerId: 'user_alice', updatedAt: at(i) }));
    }
    for (let i = 0; i < 10_000; i += 1) {
      files.push(fileRow({
        fileId: `file_other_${i}`,
        ownerId: 'user_bob',
        tenantId: i % 2 === 0 ? 'org_a' : 'org_b',
        visibility: i % 3 === 0 ? 'public' : 'private',
        updatedAt: at(100 + i),
      }));
    }
    // Alice holds a grant on 9,000 of the private files of others.
    const grants = files
      .filter((file) => file.ownerId === 'user_bob' && file.visibility === 'private')
      .slice(0, 9_000)
      .map((file) => grant(file.fileId, { userId: 'user_alice' }));
    await seed(db, files, grants);

    const page = await service(db).listFiles(alice, { limit: 20 });
    expect(page.files).toHaveLength(20);
    expect(counts.relatedPage).toBe(1);
    expect(counts.fileFindMany).toBe(0);
  });

  it('keeps going past granted rows whose grant has ended, up to listScanLimit', async () => {
    const { db, counts } = countingDb();
    // An end the store's text comparison reads as future but `isGrantExpired` reads as past.
    const odd = '2099-01-01T00:00:00+00:00 ';
    await seed(db, [
      fileRow({ fileId: 'file_gone_a', ownerId: 'user_bob', updatedAt: at(9) }),
      fileRow({ fileId: 'file_gone_b', ownerId: 'user_bob', updatedAt: at(8) }),
      fileRow({ fileId: 'file_kept', ownerId: 'user_bob', updatedAt: at(7) }),
    ], [
      grant('file_gone_a', { userId: 'user_alice' }, { expiresAt: odd }),
      grant('file_gone_b', { userId: 'user_alice' }, { expiresAt: odd }),
      grant('file_kept', { userId: 'user_alice' }),
    ]);
    const page = await service(db).listFiles(alice, { limit: 1 });
    expect(page.files.map((file) => file.fileId)).toEqual(['file_kept']);
    expect(counts.relatedPage).toBeGreaterThan(1);
  });

  it('lists a grant whose end is in the future in a zone its text compares before now', async () => {
    const { db } = countingDb();
    await seed(db, [fileRow({ fileId: 'file_zone', ownerId: 'user_bob', updatedAt: at(5) })], [
      // One hour from now at UTC-12 reads as a text before today's UTC ISO time.
      grant('file_zone', { userId: 'user_alice' }, {
        expiresAt: new Date(Date.now() + 3_600_000 - 12 * 3_600_000).toISOString().replace(/\.\d+Z$/, '-12:00'),
      }),
    ]);
    const page = await service(db).listFiles(alice, { limit: 5 });
    expect(page.files.map((file) => file.fileId)).toEqual(['file_zone']);
  });

  it('never lists a granted file to a guest, even when the store returns it', async () => {
    const { db } = countingDb();
    await seed(db, [
      fileRow({ fileId: 'file_granted', ownerId: 'user_bob', updatedAt: at(5) }),
    ], [grant('file_granted', { userId: 'anonymous' }), grant('file_granted', { tenantId: 'org_a' })]);
    const page = await service(db).listFiles(guest, { limit: 5 });
    expect(page.files).toEqual([]);
  });

  describe('a caller whose files sit behind 1,000 newer unrelated rows', () => {
    async function sparseStore() {
      const { db, counts } = countingDb();
      const files: FileRecord[] = [];
      for (let i = 0; i < 20; i += 1) {
        files.push(fileRow({ fileId: `file_alice_${String(i).padStart(2, '0')}`, ownerId: 'user_alice', updatedAt: at(i) }));
      }
      for (let i = 0; i < 1_000; i += 1) {
        files.push(fileRow({ fileId: `file_other_${i}`, ownerId: 'user_bob', updatedAt: at(100 + i) }));
      }
      await seed(db, files);
      return { db, counts, owned: files.slice(0, 20).map((file) => file.fileId).reverse() };
    }

    it('lists all of them in one page without a key, by the portable reads', async () => {
      const { db, owned } = await sparseStore();
      const page = await service(db).listFiles(alice, { limit: 20 });
      expect(page.files.map((file) => file.fileId)).toEqual(owned);
    });

    it('reaches all of them with a key, one bounded read per request', async () => {
      const { db, counts, owned } = await sparseStore();
      const svc = createFileService({
        db,
        storage: { capabilities: { signedDownloadUrls: true } } as any,
        events: createEventEmitter(),
        namespace: NAMESPACE,
        listCursorKey: 'test-list-cursor-key-not-a-real-secret',
      });
      const seen: string[] = [];
      let cursor: string | undefined;
      let requests = 0;
      do {
        const before = counts.relatedPage;
        const page = await svc.listFiles(alice, { limit: 20, cursor });
        expect(counts.relatedPage - before).toBeLessThanOrEqual(3);
        seen.push(...page.files.map((file) => file.fileId));
        cursor = page.nextCursor;
        requests += 1;
      } while (cursor && requests < 50);
      expect(seen).toEqual(owned);
    });
  });

  it('falls back to the portable reads when the adapter declares related paging for other models only', async () => {
    const { files, grants, listed } = mixedStore();
    const db = memoryAdapter({
      adapterSchema: {
        records: {
          modelName: 'records',
          fields: { id: { type: 'string', required: true }, revision: { type: 'number', required: true } },
          relatedPageIndexes: [{
            fields: [{ field: 'revision', direction: 'desc' }, { field: 'id', direction: 'asc' }],
            unique: true,
          }],
        },
      },
    });
    expect(typeof db.findRelatedPage).toBe('function');
    await seed(db, files, grants);
    expect((await pagesOf(service(db), alice, 3)).flat()).toEqual(listed);
  });

  it('falls back to the portable reads when the schema declares no related paging', async () => {
    const { files, grants, listed } = mixedStore();
    const { db, counts } = countingDb(false);
    await seed(db, files, grants);
    const pages = await pagesOf(service(db), alice, 3);
    expect(pages.flat()).toEqual(listed);
    expect(counts.fileFindMany).toBeGreaterThan(0);
  });
});
