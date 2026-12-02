import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import type { Adapter, FindManyParams, WhereClause } from '@superfunctions/db';
import type { FileProviderContext } from '@superfunctions/files';
import { describe, expect, it } from 'vitest';
import { createFileFn, getSchema, type Authorizer, type FileRecord } from '../src/index.js';
import { createFileService } from '../src/files/service.js';
import { createEventEmitter } from '../src/events.js';

// FILE-99 (audit F-10): `GET /` does bounded work per request. The built-in
// read rules run in the store query; a custom authorizer sees at most
// `listScanLimit` rows per request.

const NAMESPACE = 'filefn';
const BASE_MS = Date.parse('2026-03-20T00:00:00.000Z');

interface CountingDbOptions {
  /** Refuse a statement binding more values than this, as D1 does past 100. */
  maxBoundValues?: number;
  /** Compare `eq` on these `files` fields case-insensitively, like a `_ci` collation. */
  caseInsensitive?: string[];
}

function boundValues(where: WhereClause[] = []): number {
  return where.reduce((sum, clause) => sum + (Array.isArray(clause.value) ? clause.value.length : 1), 0);
}

/** A memory adapter that counts the `files` rows and grant rows each read returns. */
function countingDb(options: CountingDbOptions = {}) {
  const inner = memoryAdapter();
  const reads = { fileRows: 0, fileQueries: 0, grantQueries: 0, maxBatch: 0 };
  const loose = new Set(options.caseInsensitive ?? []);
  async function findFiles(params: FindManyParams) {
    if (loose.size === 0) return inner.findMany(params);
    // Run the case-insensitive clauses here, then order and limit like a store.
    const where = params.where ?? [];
    const strict = where.filter((clause) => !(clause.operator === 'eq' && loose.has(clause.field)));
    const rows = (await inner.findMany<Record<string, unknown>>({ ...params, where: strict, limit: undefined }))
      .filter((row) => where.every((clause) => strict.includes(clause)
        || String(row[clause.field] ?? '').toLowerCase() === String(clause.value ?? '').toLowerCase()));
    return params.limit === undefined ? rows : rows.slice(0, params.limit);
  }
  const db = new Proxy(inner, {
    get(target, prop) {
      if (prop === 'findMany' || prop === 'findOne') {
        return async (params: FindManyParams) => {
          if (options.maxBoundValues !== undefined && boundValues(params.where) > options.maxBoundValues) {
            throw new Error('too many SQL variables');
          }
          const result = prop === 'findMany' && params.model === 'files'
            ? await findFiles(params)
            : await (target as any)[prop](params);
          if (params.model === 'files') {
            const rows = Array.isArray(result) ? result.length : result ? 1 : 0;
            reads.fileQueries += 1;
            reads.fileRows += rows;
            reads.maxBatch = Math.max(reads.maxBatch, rows);
          } else if (params.model === 'filePermissions') {
            reads.grantQueries += 1;
          }
          return result;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Adapter;
  return {
    db,
    reads,
    reset: () => Object.assign(reads, { fileRows: 0, fileQueries: 0, grantQueries: 0, maxBatch: 0 }),
  };
}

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

async function seed(db: Adapter, files: FileRecord[], grants: Record<string, unknown>[] = []) {
  if (files.length > 0) await db.createMany({ model: 'files', data: files, namespace: NAMESPACE });
  if (grants.length > 0) await db.createMany({ model: 'filePermissions', data: grants, namespace: NAMESPACE });
}

function service(db: Adapter, options: { authorizer?: Authorizer; listScanLimit?: number } = {}) {
  return createFileService({
    db,
    storage: { capabilities: { signedDownloadUrls: true } } as any,
    events: createEventEmitter(),
    namespace: NAMESPACE,
    ...options,
  });
}

type Lister = (ctx: FileProviderContext, options: { cursor?: string; limit?: number }) => Promise<{
  files: FileRecord[];
  nextCursor?: string;
}>;

/** Follows `nextCursor` until it is absent; returns every page's file IDs. */
async function listAllPages(list: Lister, ctx: FileProviderContext, limit: number, maxPages = 200) {
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const page = await list(ctx, { limit, cursor });
    pages.push(page.files.map((file) => file.fileId));
    cursor = page.nextCursor;
  } while (cursor && pages.length < maxPages);
  expect(cursor).toBeUndefined();
  return pages;
}

function decodeCursor(cursor: string): { updatedAt: string; fileId: string } {
  return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
}

const alice: FileProviderContext = { principalId: 'user_alice', tenantId: 'org_a' };

describe('listFiles with the built-in read rules (FILE-99)', () => {
  it('reads one page of the caller\'s files, not every row of the store', async () => {
    const { db, reads, reset } = countingDb();
    const files: FileRecord[] = [];
    for (let i = 0; i < 20; i += 1) {
      files.push(fileRow({ fileId: `file_alice_${i}`, ownerId: 'user_alice', updatedAt: at(i) }));
    }
    // 10,000 rows of other users: private ones in Alice's tenant and every
    // visibility in other tenants, newer than all of Alice's files.
    const visibilities = ['private', 'public', 'shared'] as const;
    for (let i = 0; i < 10_000; i += 1) {
      const sameTenant = i % 2 === 0;
      files.push(fileRow({
        fileId: `file_other_${i}`,
        ownerId: `user_${i % 50}`,
        tenantId: sameTenant ? 'org_a' : `org_${i % 7}x`,
        visibility: sameTenant ? 'private' : visibilities[i % 3],
        updatedAt: at(1_000 + i),
      }));
    }
    await seed(db, files);
    reset();

    const page = await service(db).listFiles(alice, { limit: 20 });

    expect(page.files.map((file) => file.fileId)).toEqual(
      Array.from({ length: 20 }, (_, i) => `file_alice_${19 - i}`),
    );
    expect(page.nextCursor).toBeUndefined();
    // One page (limit + 1 rows at most per rule), never the 10,020 rows the
    // full scan read, plus the grant lookup (by user and by tenant).
    expect(reads.fileRows).toBeLessThanOrEqual(21);
    expect(reads.grantQueries).toBe(2);
  });

  // Alice's listable files, newest first, ties by file ID in code-unit order,
  // the order the store applies (so `file_t_B` comes before `file_t_a`).
  const expectedOrder = [
    'file_public_new', // tenant-public, newest
    'file_t_B', 'file_t_D', 'file_t_a', 'file_t_c', 'file_t_e', // a tie group
    'file_granted_cross_tenant', // read grant to Alice on another tenant's file
    'file_shared', // shared in Alice's tenant
    'file_tenant_granted', // tenant grant to org_a on another tenant's file
    'file_own_old',
  ];

  async function parityStore() {
    const { db, reads } = countingDb();
    await seed(db, [
      fileRow({ fileId: 'file_public_new', ownerId: 'user_bob', visibility: 'public', updatedAt: at(100) }),
      ...['file_t_c', 'file_t_B', 'file_t_e', 'file_t_a', 'file_t_D'].map((fileId) =>
        fileRow({ fileId, ownerId: 'user_alice', updatedAt: at(90) })),
      fileRow({ fileId: 'file_granted_cross_tenant', ownerId: 'user_carol', tenantId: 'org_b', updatedAt: at(80) }),
      fileRow({ fileId: 'file_shared', ownerId: 'user_bob', visibility: 'shared', updatedAt: at(70) }),
      fileRow({ fileId: 'file_tenant_granted', ownerId: 'user_carol', tenantId: 'org_c', updatedAt: at(60) }),
      fileRow({ fileId: 'file_own_old', ownerId: 'user_alice', updatedAt: at(10) }),
      // Not listable for Alice.
      fileRow({ fileId: 'file_bob_private', ownerId: 'user_bob', updatedAt: at(95) }),
      fileRow({ fileId: 'file_expired_grant', ownerId: 'user_carol', tenantId: 'org_b', updatedAt: at(85) }),
      fileRow({ fileId: 'file_other_tenant_shared', ownerId: 'user_carol', tenantId: 'org_b', visibility: 'shared', updatedAt: at(75) }),
    ], [
      { permissionId: 'perm_1', fileId: 'file_granted_cross_tenant', userId: 'user_alice', canRead: true },
      { permissionId: 'perm_2', fileId: 'file_tenant_granted', tenantId: 'org_a', canRead: true },
      { permissionId: 'perm_3', fileId: 'file_expired_grant', userId: 'user_alice', canRead: true, expiresAt: '2020-01-01T00:00:00.000Z' },
      { permissionId: 'perm_4', fileId: 'file_bob_private', userId: 'user_alice', canRead: false },
    ]);
    return { db, reads };
  }

  it.each([1, 2, 3, 4, 100])('lists owner, tenant-public, shared and granted files in the same order across pages of %i', async (limit) => {
    const { db } = await parityStore();
    const files = service(db);

    const pages = await listAllPages((ctx, options) => files.listFiles(ctx, options), alice, limit);

    expect(pages.flat()).toEqual(expectedOrder);
    expect(pages.slice(0, -1).every((page) => page.length === limit)).toBe(true);
  });

  it('continues from a legacy file-ID cursor as from the tuple cursor of the same file', async () => {
    const { db } = await parityStore();
    const files = service(db);

    const first = await files.listFiles(alice, { limit: 3 });
    expect(first.files.map((file) => file.fileId)).toEqual(expectedOrder.slice(0, 3));
    expect(decodeCursor(first.nextCursor!)).toEqual({ updatedAt: at(90), fileId: 'file_t_D' });

    const fromTuple = await files.listFiles(alice, { limit: 3, cursor: first.nextCursor });
    const fromLegacy = await files.listFiles(alice, { limit: 3, cursor: 'file_t_D' });
    expect(fromLegacy).toEqual(fromTuple);
    expect(fromLegacy.files.map((file) => file.fileId)).toEqual(expectedOrder.slice(3, 6));

    // A legacy cursor naming a file Alice can't list (or no file) starts over, as before.
    for (const cursor of ['file_bob_private', 'file_missing']) {
      const restarted = await files.listFiles(alice, { limit: 3, cursor });
      expect(restarted.files.map((file) => file.fileId)).toEqual(expectedOrder.slice(0, 3));
    }
  });

  it.each([
    {
      caller: 'an anonymous caller (principal anonymous)',
      ctx: { principalId: 'anonymous' },
      expected: ['file_public_no_tenant'],
    },
    {
      caller: 'an anonymous caller (no principal)',
      ctx: {},
      expected: ['file_public_no_tenant'],
    },
    {
      caller: 'a signed-in caller of org_a',
      ctx: { principalId: 'user_alice', tenantId: 'org_a' },
      expected: ['file_public_org_a', 'file_shared_org_a', 'file_alice_org_a'],
    },
    {
      caller: 'a signed-in caller without a tenant',
      ctx: { principalId: 'user_alice' },
      expected: ['file_public_no_tenant', 'file_alice_no_tenant'],
    },
  ])('lists for $caller only the public files of their own tenant and their own files there', async ({ ctx, expected }) => {
    const { db } = countingDb();
    await seed(db, [
      fileRow({ fileId: 'file_public_no_tenant', ownerId: 'user_bob', tenantId: null, visibility: 'public', updatedAt: at(9) }),
      fileRow({ fileId: 'file_public_org_a', ownerId: 'user_bob', tenantId: 'org_a', visibility: 'public', updatedAt: at(8) }),
      fileRow({ fileId: 'file_public_org_b', ownerId: 'user_bob', tenantId: 'org_b', visibility: 'public', updatedAt: at(7) }),
      fileRow({ fileId: 'file_shared_org_a', ownerId: 'user_bob', tenantId: 'org_a', visibility: 'shared', updatedAt: at(6) }),
      fileRow({ fileId: 'file_shared_no_tenant', ownerId: 'user_bob', tenantId: null, visibility: 'shared', updatedAt: at(5) }),
      fileRow({ fileId: 'file_alice_org_a', ownerId: 'user_alice', tenantId: 'org_a', updatedAt: at(4) }),
      fileRow({ fileId: 'file_alice_org_b', ownerId: 'user_alice', tenantId: 'org_b', updatedAt: at(3) }),
      fileRow({ fileId: 'file_alice_no_tenant', ownerId: 'user_alice', tenantId: null, updatedAt: at(2) }),
      // Nobody owns an anonymous upload: a private one is not listed to guests.
      fileRow({ fileId: 'file_anonymous_private', ownerId: 'anonymous', tenantId: null, updatedAt: at(1) }),
    ]);

    const page = await service(db).listFiles(ctx, { limit: 100 });

    expect(page.files.map((file) => file.fileId)).toEqual(expected);
  });
});

describe('listFiles with the built-in read rules on large or unusual stores (FILE-99)', () => {
  // `importObject` keeps the caller's `createdAt` as `updatedAt`, so a bulk
  // import leaves many files sharing one timestamp.
  const IMPORTED_AT = at(500);

  it('pages through 1,000 files sharing one updatedAt reading about one page per request', async () => {
    const { db, reads, reset } = countingDb();
    const own = Array.from({ length: 1_000 }, (_, i) => `file_import_${String(i).padStart(4, '0')}`);
    await seed(db, [
      ...own.map((fileId) => fileRow({ fileId, ownerId: 'user_alice', updatedAt: IMPORTED_AT })),
      // Bob's private files in the same tie group, never Alice's to read.
      ...Array.from({ length: 1_000 }, (_, i) =>
        fileRow({ fileId: `file_bob_${String(i).padStart(4, '0')}`, ownerId: 'user_bob', updatedAt: IMPORTED_AT })),
    ]);
    const files = service(db);
    const list: Lister = async (ctx, options) => {
      reset();
      const page = await files.listFiles(ctx, options);
      // One page (limit + 1 rows) of the caller's own rule, nothing else.
      expect(reads.fileRows).toBeLessThanOrEqual(21);
      return page;
    };

    const pages = await listAllPages(list, alice, 20, 100);

    expect(pages.flat()).toEqual(own);
    expect(pages).toHaveLength(50);
  });

  it('lists 250 granted files across pages without binding more than 100 values per read', async () => {
    const { db, reads, reset } = countingDb({ maxBoundValues: 100 });
    const granted = Array.from({ length: 250 }, (_, i) => `file_grant_${String(i).padStart(3, '0')}`);
    await seed(db, [
      ...granted.map((fileId, i) =>
        fileRow({ fileId, ownerId: 'user_carol', tenantId: 'org_b', updatedAt: at(1_000 - Math.floor(i / 3)) })),
      fileRow({ fileId: 'file_own', ownerId: 'user_alice', updatedAt: at(900) }),
      fileRow({ fileId: 'file_not_granted', ownerId: 'user_carol', tenantId: 'org_b', updatedAt: at(950) }),
    ], granted.map((fileId, i) => ({ permissionId: `perm_${i}`, fileId, userId: 'user_alice', canRead: true })));
    const files = service(db);
    // Newest first; ties (three grants per second) by file ID.
    const expected = [...granted, 'file_own'];

    for (const limit of [7, 100]) {
      const pages = await listAllPages((ctx, options) => files.listFiles(ctx, options), alice, limit);
      expect(pages.flat()).toEqual(expected);
      expect(pages.slice(0, -1).every((page) => page.length === limit)).toBe(true);
    }
    reset();
    await files.listFiles(alice, { limit: 20 });
    // Three grant chunks plus the public, shared and own rules, a page each.
    expect(reads.maxBatch).toBeLessThanOrEqual(21);
  });

  it.each([
    { listScanLimit: undefined, firstPage: ['file_org_a_old'] },
    { listScanLimit: 5, firstPage: [] },
  ])('keeps paging past rows a case-insensitive store matched but the rules drop (listScanLimit $listScanLimit)', async ({
    listScanLimit,
    firstPage,
  }) => {
    const { db } = countingDb({ caseInsensitive: ['tenantId', 'ownerId'] });
    await seed(db, [
      // Newer public files of tenant `ORG_A`, which `org_a` matches only case-insensitively.
      ...Array.from({ length: 30 }, (_, i) =>
        fileRow({ fileId: `file_upper_${i}`, ownerId: 'user_bob', tenantId: 'ORG_A', visibility: 'public', updatedAt: at(100 + i) })),
      fileRow({ fileId: 'file_org_a_old', ownerId: 'user_bob', tenantId: 'org_a', visibility: 'public', updatedAt: at(1) }),
    ]);
    const files = service(db, { listScanLimit });

    const first = await files.listFiles(alice, { limit: 1 });
    expect(first.files.map((file) => file.fileId)).toEqual(firstPage);
    if (firstPage.length === 0) {
      // The page stopped at the skip limit and says where to continue.
      expect(first.nextCursor).toBeDefined();
    }
    const pages = await listAllPages((ctx, options) => files.listFiles(ctx, options), alice, 1);
    expect(pages.flat()).toEqual(['file_org_a_old']);
  });
});

describe('listFiles with a custom authorizer (FILE-99)', () => {
  // Every other file (by list position) is readable; pairs of files share an
  // `updatedAt`, so scan-limit stops fall on tie groups too.
  async function alternatingStore(count: number) {
    const { db, reads } = countingDb();
    const files: FileRecord[] = [];
    for (let i = 0; i < count; i += 1) {
      files.push(fileRow({
        fileId: `file_${String(i).padStart(3, '0')}`,
        ownerId: `user_${i % 3}`,
        tenantId: `org_${i % 2}`,
        updatedAt: at(count - Math.floor(i / 2)),
      }));
    }
    await seed(db, files);
    const allowed = files.filter((_, i) => i % 2 === 0).map((file) => file.fileId);
    let calls = 0;
    const authorizer: Authorizer = {
      async canRead(file) {
        calls += 1;
        return allowed.includes(file.fileId);
      },
      async canWrite() { return false; },
      async canDelete() { return false; },
    };
    return { db, reads, allowed, authorizer, takeCalls: () => { const n = calls; calls = 0; return n; } };
  }

  it('scans at most listScanLimit rows per request and pages through every allowed file once', async () => {
    const { db, allowed, authorizer, takeCalls } = await alternatingStore(40);
    const fileFn = createFileFn({
      database: db,
      storage: { capabilities: { signedDownloadUrls: true } } as any,
      namespace: NAMESPACE,
      authorizer,
      listScanLimit: 7,
    });
    const list: Lister = async (ctx, options) => {
      const page = await fileFn.listFiles(options, ctx) as { files: FileRecord[]; nextCursor?: string };
      // Never more than the limit of rows per request.
      expect(takeCalls()).toBeLessThanOrEqual(7);
      // A partial page's cursor names a position, never a file the caller can't read.
      if (page.nextCursor) {
        const { fileId } = decodeCursor(page.nextCursor);
        expect(fileId === '' || page.files.some((file) => file.fileId === fileId)).toBe(true);
      }
      return page;
    };

    const first = await list(alice, { limit: 20 });
    expect(first.files.length).toBeGreaterThan(0);
    expect(first.files.length).toBeLessThan(20);
    expect(first.nextCursor).toBeDefined();

    const pages = await listAllPages(list, alice, 20);
    expect(pages.flat()).toEqual(allowed);
    expect(pages.length).toBeGreaterThan(1);
  });

  it('splits only an updatedAt group larger than listScanLimit and still reaches every allowed file once', async () => {
    const { db, authorizer, allowed, takeCalls } = await alternatingStore(0);
    const files: FileRecord[] = Array.from({ length: 1_000 }, (_, i) =>
      fileRow({ fileId: `file_import_${String(i).padStart(4, '0')}`, ownerId: 'user_bob', updatedAt: at(500) }));
    await seed(db, files);
    allowed.push(...files.filter((_, i) => i % 2 === 0).map((file) => file.fileId));
    const list = service(db, { authorizer, listScanLimit: 7 });

    const pages = await listAllPages(async (ctx, options) => {
      const page = await list.listFiles(ctx, options);
      expect(takeCalls()).toBeLessThanOrEqual(7);
      return page;
    }, alice, 20, 400);

    expect(pages.flat()).toEqual(allowed);
  });

  it('counts a legacy cursor\'s anchor in listScanLimit and still moves forward', async () => {
    const { db, authorizer, allowed, takeCalls } = await alternatingStore(12);
    const list = service(db, { authorizer, listScanLimit: 1 });

    const fromLegacy = await list.listFiles(alice, { limit: 5, cursor: allowed[0] });
    expect(takeCalls()).toBe(1);
    expect(fromLegacy.files).toEqual([]);
    expect(decodeCursor(fromLegacy.nextCursor!).fileId).toBe(allowed[0]);

    const next = await list.listFiles(alice, { limit: 5, cursor: fromLegacy.nextCursor });
    expect(takeCalls()).toBe(1);
    expect(next.nextCursor).toBeDefined();
  });

  it('defaults listScanLimit to 500 and resumes after the rows it scanned', async () => {
    const { db, authorizer, takeCalls } = await alternatingStore(0);
    const files: FileRecord[] = [];
    for (let i = 0; i < 501; i += 1) {
      files.push(fileRow({ fileId: `file_denied_${i}`, ownerId: 'user_bob', updatedAt: at(1_000 - i) }));
    }
    await seed(db, files);
    const list = service(db, { authorizer });

    const first = await list.listFiles(alice, { limit: 20 });
    expect(takeCalls()).toBe(500);
    expect(first.files).toEqual([]);
    expect(decodeCursor(first.nextCursor!)).toEqual({ updatedAt: new Date(BASE_MS + 501_000 - 1).toISOString(), fileId: '' });

    const second = await list.listFiles(alice, { limit: 20, cursor: first.nextCursor });
    expect(takeCalls()).toBe(1);
    expect(second).toEqual({ files: [] });
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects listScanLimit %s', (listScanLimit) => {
    expect(() => service(memoryAdapter(), { listScanLimit })).toThrow('listScanLimit must be a positive integer');
  });
});


describe('files schema list indexes (FILE-99)', () => {
  it('declares indexes that serve the list order for each read', () => {
    const files = getSchema({ namespace: 'ns' }).schemas.find((table) => table.modelName === 'files')!;
    expect(files.indexes).toEqual(expect.arrayContaining([
      { name: 'ns_files_list_idx', fields: ['updatedAt', 'fileId'] },
      { name: 'ns_files_tenant_list_idx', fields: ['tenantId', 'visibility', 'updatedAt', 'fileId'] },
      { name: 'ns_files_owner_list_idx', fields: ['ownerId', 'tenantId', 'updatedAt', 'fileId'] },
    ]));
  });
});
