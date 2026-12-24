import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import type { Adapter, FindManyParams, WhereClause } from '@superfunctions/db';
import type { FileProviderContext } from '@superfunctions/files';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFileFn, getSchema, type Authorizer, type FileRecord } from '../src/index.js';
import { createFileService, type FileServiceConfig } from '../src/files/service.js';
import { createEventEmitter } from '../src/events.js';
import { createListCursorSealer } from '../src/files/list-cursor.js';

// FILE-99 (audit F-10): the built-in list rules run in bounded store queries.
// FILE-106: a custom authorizer is asked about a bounded number of files per request.

const NAMESPACE = 'filefn';
const BASE_MS = Date.parse('2026-03-20T00:00:00.000Z');

interface CountingDbOptions {
  /** Refuse a statement binding more values than this, as D1 does past 100. */
  maxBoundValues?: number;
  /** Compare `eq` on these `files` fields case-insensitively, like a `_ci` collation. */
  caseInsensitive?: string[];
  /** Order, compare and match (`in`) `files.fileId` with this collation, as a store at a locale collation does. */
  fileIdCollation?: (a: string, b: string) => number;
  /** Order and compare (`eq`, `lt`, `gt`) `files.updatedAt` with this collation, as a store at an ICU or UCA collation does. */
  updatedAtCollation?: (a: string, b: string) => number;
  /** Refuse a bound string holding NUL, as Postgres refuses it in a text parameter. */
  refuseNul?: boolean;
  /** Serve `files` reads with a `fileId in` filter by primary key, as a SQL store does, from rows seeded before the first read. */
  fileIdIndex?: boolean;
  /** Runs before each `files` read or count is served, to change the store between a request's reads. */
  beforeFileRead?: (params: FindManyParams) => Promise<void> | void;
}

function boundValues(where: WhereClause[] = []): number {
  return where.reduce((sum, clause) => sum + (Array.isArray(clause.value) ? clause.value.length : 1), 0);
}

/** Every `files` read a counting double served, for checking query shapes. */
type FileRead = Pick<FindManyParams, 'where' | 'orderBy' | 'limit' | 'offset'>;

/** A memory adapter that counts the `files` rows and grant rows each read returns. */
function countingDb(options: CountingDbOptions = {}) {
  const inner = memoryAdapter();
  const reads = { fileRows: 0, fileQueries: 0, grantQueries: 0, maxBatch: 0 };
  const fileReads: FileRead[] = [];
  const loose = new Set(options.caseInsensitive ?? []);
  const collations = new Map<string, (a: string, b: string) => number>();
  if (options.fileIdCollation) collations.set('fileId', options.fileIdCollation);
  if (options.updatedAtCollation) collations.set('updatedAt', options.updatedAtCollation);
  const collatedOperators: Record<string, string[]> = { fileId: ['gt', 'lt', 'in'], updatedAt: ['eq', 'gt', 'lt'] };
  /** Whether the double compares this clause itself instead of the memory adapter. */
  const ownClause = (clause: WhereClause) =>
    (clause.operator === 'eq' && loose.has(clause.field))
    || (collations.has(clause.field) && collatedOperators[clause.field].includes(clause.operator));
  function matches(row: Record<string, unknown>, clause: WhereClause): boolean {
    if (clause.operator === 'eq' && loose.has(clause.field)) {
      return String(row[clause.field] ?? '').toLowerCase() === String(clause.value ?? '').toLowerCase();
    }
    const collate = collations.get(clause.field)!;
    const value = String(row[clause.field]);
    if (clause.operator === 'in') {
      return (clause.value as unknown[]).some((other) => collate(value, String(other)) === 0);
    }
    const order = collate(value, String(clause.value));
    if (clause.operator === 'eq') return order === 0;
    return clause.operator === 'gt' ? order > 0 : order < 0;
  }
  function compareRows(a: Record<string, unknown>, b: Record<string, unknown>, orderBy: FindManyParams['orderBy'] = []) {
    for (const { field, direction } of orderBy) {
      const x = String(a[field]);
      const y = String(b[field]);
      const collate = collations.get(field);
      const order = collate ? collate(x, y) : x < y ? -1 : x > y ? 1 : 0;
      if (order !== 0) return direction === 'asc' ? order : -order;
    }
    return 0;
  }
  let byFileId: Map<string, Record<string, unknown>> | undefined;
  /** The rows a `fileId in` filter names, by primary key, filtered by the rest like the memory adapter does. */
  async function indexedRows(where: WhereClause[], ids: unknown[]) {
    byFileId ??= new Map((await inner.findMany<Record<string, unknown>>({ model: 'files', namespace: NAMESPACE }))
      .map((row) => [String(row.fileId), row]));
    const index = byFileId;
    const plain = (row: Record<string, unknown>, clause: WhereClause) => {
      const value = row[clause.field] as string;
      if (clause.operator === 'in') return (clause.value as unknown[]).includes(value);
      if (clause.operator === 'eq') return clause.value === null ? value == null : value === clause.value;
      return clause.operator === 'gt' ? value > (clause.value as string) : value < (clause.value as string);
    };
    return ids.flatMap((id) => index.get(String(id)) ?? [])
      .filter((row) => where.every((clause) => (ownClause(clause) ? matches(row, clause) : plain(row, clause))));
  }
  async function findFiles(params: FindManyParams) {
    const where = params.where ?? [];
    const ids = options.fileIdIndex ? where.find((clause) => clause.field === 'fileId' && clause.operator === 'in') : undefined;
    if (loose.size === 0 && collations.size === 0 && !ids) return inner.findMany(params);
    // Run the clauses this store compares differently here, then order and page like a store.
    const rows = (ids
      ? await indexedRows(where, ids.value as unknown[])
      : (await inner.findMany<Record<string, unknown>>({
        model: params.model,
        namespace: params.namespace,
        where: where.filter((clause) => !ownClause(clause)),
      })).filter((row) => where.every((clause) => !ownClause(clause) || matches(row, clause))))
      .sort((a, b) => compareRows(a, b, params.orderBy));
    const start = params.offset ?? 0;
    return rows.slice(start, params.limit === undefined ? undefined : start + params.limit);
  }
  const db = new Proxy(inner, {
    get(target, prop) {
      if (prop === 'count') {
        // A files count runs like a read (so it follows the double's comparisons) and counts as a query.
        return async (params: FindManyParams) => {
          if (params.model !== 'files') return (target as any).count(params);
          await options.beforeFileRead?.(params);
          reads.fileQueries += 1;
          return (await findFiles({ ...params, limit: undefined })).length;
        };
      }
      if (prop === 'findMany' || prop === 'findOne') {
        return async (params: FindManyParams) => {
          if (options.maxBoundValues !== undefined && boundValues(params.where) > options.maxBoundValues) {
            throw new Error('too many SQL variables');
          }
          if (options.refuseNul && (params.where ?? []).some((clause) => [clause.value].flat().some((v) => String(v).includes('\0')))) {
            throw new Error('invalid byte sequence for encoding "UTF8": 0x00');
          }
          if (params.model === 'files') await options.beforeFileRead?.(params);
          const result = params.model !== 'files'
            ? await (target as any)[prop](params)
            : prop === 'findMany'
              ? await findFiles(params)
              : (await findFiles({ ...params, limit: 1 }))[0] ?? null;
          if (params.model === 'files') {
            if (prop === 'findMany') {
              fileReads.push({ where: params.where, orderBy: params.orderBy, limit: params.limit, offset: params.offset });
            }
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
    fileReads,
    reset: () => {
      Object.assign(reads, { fileRows: 0, fileQueries: 0, grantQueries: 0, maxBatch: 0 });
      fileReads.length = 0;
    },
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

/** A made-up list cursor key for these tests; `listCursorKey: undefined` leaves a service without one. */
const LIST_CURSOR_KEY = 'test-list-cursor-key-not-a-real-secret';

type ServiceOptions = Pick<FileServiceConfig, 'authorizer' | 'listScanLimit' | 'listCursorKey'>;

function service(db: Adapter, options: ServiceOptions = {}) {
  return createFileService({
    db,
    storage: { capabilities: { signedDownloadUrls: true } } as any,
    events: createEventEmitter(),
    namespace: NAMESPACE,
    listCursorKey: LIST_CURSOR_KEY,
    ...options,
  });
}

type Lister = (ctx: FileProviderContext, options: { cursor?: string; limit?: number }) => Promise<{
  files: FileRecord[];
  nextCursor?: string;
}>;

/** Follows `nextCursor` (from `cursor`) until it is absent (or `maxPages` when told to stop there); returns every page's file IDs. */
async function listAllPages(
  list: Lister,
  ctx: FileProviderContext,
  limit: number,
  maxPages = 200,
  cursor?: string,
  stopAtMaxPages = false,
) {
  const pages: string[][] = [];
  do {
    const page = await list(ctx, { limit, cursor });
    pages.push(page.files.map((file) => file.fileId));
    cursor = page.nextCursor;
  } while (cursor && pages.length < maxPages);
  if (!stopAtMaxPages) expect(cursor).toBeUndefined();
  return pages;
}

function decodeCursor(cursor: string): { updatedAt: string; fileId: string } {
  return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
}

/**
 * Checks that a page's cursor discloses no row the caller can't list: it is a
 * tuple naming a listed file, or sealed, and then neither its text nor its
 * decoded bytes hold any of `hidden` (file IDs and timestamps of such rows).
 */
function expectUndisclosing(cursor: string | undefined, listed: string[], hidden: string[]) {
  if (!cursor) return;
  if (!cursor.startsWith('lc1.')) {
    expect(listed).toContain(decodeCursor(cursor).fileId);
    return;
  }
  const bytes = Buffer.from(cursor.slice(4), 'base64url').toString('latin1');
  for (const value of hidden) {
    expect(cursor).not.toContain(value);
    expect(bytes).not.toContain(value);
  }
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

  async function parityStore(options: CountingDbOptions = {}) {
    const { db, reads } = countingDb(options);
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
      caller: 'an anonymous caller of org_a (principal anonymous)',
      ctx: { principalId: 'anonymous', tenantId: 'org_a' },
      expected: ['file_public_org_a'],
    },
    {
      caller: 'an anonymous caller of org_a (no principal)',
      ctx: { tenantId: 'org_a' },
      expected: ['file_public_org_a'],
    },
    {
      caller: 'a signed-in caller of org_a',
      ctx: { principalId: 'user_alice', tenantId: 'org_a' },
      expected: ['file_public_org_a', 'file_shared_org_a', 'file_alice_org_a', 'file_granted_to_org_a'],
    },
    {
      caller: 'a signed-in caller without a tenant',
      ctx: { principalId: 'user_alice' },
      expected: ['file_public_no_tenant', 'file_alice_no_tenant'],
    },
  ])('lists for $caller only the public files of their own tenant, and to a signed-in caller their own, shared and granted files', async ({ ctx, expected }) => {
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
      // Private files of another tenant granted to every guest and to tenant org_a.
      fileRow({ fileId: 'file_granted_to_anonymous', ownerId: 'user_bob', tenantId: 'org_b', updatedAt: at(0.5) }),
      fileRow({ fileId: 'file_granted_to_org_a', ownerId: 'user_bob', tenantId: 'org_b', updatedAt: at(0.25) }),
    ], [
      { permissionId: 'perm_anonymous', fileId: 'file_granted_to_anonymous', userId: 'anonymous', canRead: true },
      { permissionId: 'perm_org_a', fileId: 'file_granted_to_org_a', tenantId: 'org_a', canRead: true },
    ]);

    const page = await service(db).listFiles(ctx, { limit: 100 });

    expect(page.files.map((file) => file.fileId)).toEqual(expected);
  });

  const encode = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  it.each([
    { cursor: 'a tuple file ID holding NUL', value: encode({ updatedAt: at(90), fileId: 'file_t_D\0' }) },
    { cursor: 'a legacy file ID holding NUL', value: 'file_t_D\0' },
    { cursor: 'a tuple file ID with a control character', value: encode({ updatedAt: at(90), fileId: 'file_\u0001' }) },
    { cursor: 'an over-long file ID', value: encode({ updatedAt: at(90), fileId: `file_${'x'.repeat(300)}` }) },
  ])('lists from the start for $cursor without passing it to the store', async ({ value }) => {
    const { db } = await parityStore({ refuseNul: true });

    const page = await service(db).listFiles(alice, { limit: 3, cursor: value });

    expect(page.files.map((file) => file.fileId)).toEqual(expectedOrder.slice(0, 3));
  });

  // Postgres refuses NUL in text parameters, even when Date.parse accepts it.
  const controlUpdatedAt = [
    { updatedAt: 'ending in NUL', value: `${at(90)}\0` },
    { updatedAt: 'holding NUL', value: `${at(90).slice(0, -1)}\0Z` },
    { updatedAt: 'holding NUL after the second', value: `${at(90).slice(0, 19)}\0${at(90).slice(19)}` },
    { updatedAt: 'ending in another control character', value: `${at(90)}\u0001` },
  ];
  it.each(controlUpdatedAt.flatMap((row) => [false, true].map((sealed) => ({ ...row, sealed }))))(
    'lists from the start for a cursor whose updatedAt is $updatedAt (sealed $sealed)',
    async ({ value, sealed }) => {
      const { db } = await parityStore({ refuseNul: true });
      const files = service(db);
      const position = { updatedAt: value, fileId: 'file_t_D' };
      const binding = JSON.stringify([alice.tenantId, alice.principalId]);
      const cursor = sealed ? await createListCursorSealer(LIST_CURSOR_KEY).seal(position, binding) : encode(position);
      const start = await files.listFiles(alice, { limit: 3 });

      const page = await files.listFiles(alice, { limit: 3, cursor });

      expect(page.files.map((file) => file.fileId)).toEqual(start.files.map((file) => file.fileId));
    },
  );

  it('lists from the start for a legacy cursor matching another file only case-insensitively', async () => {
    const { db } = await parityStore({ caseInsensitive: ['fileId'] });
    const files = service(db);

    // The store finds `file_t_D` for `FILE_T_D`; the cursor names no file.
    for (const cursor of ['FILE_T_D', 'file_t_d']) {
      const page = await files.listFiles(alice, { limit: 3, cursor });
      expect(page.files.map((file) => file.fileId)).toEqual(expectedOrder.slice(0, 3));
    }
    const exact = await files.listFiles(alice, { limit: 3, cursor: 'file_t_D' });
    expect(exact.files.map((file) => file.fileId)).toEqual(expectedOrder.slice(3, 6));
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
    const rowsPerPage: number[] = [];
    const list: Lister = async (ctx, options) => {
      reset();
      const page = await files.listFiles(ctx, options);
      rowsPerPage.push(reads.fileRows);
      return page;
    };

    const pages = await listAllPages(list, alice, 20, 100);

    expect(pages.flat()).toEqual(own);
    expect(pages).toHaveLength(50);
    // One page (limit + 1 rows) of the caller's own rule per request, nothing
    // else. The first request also reads one page of the group backward
    // before reading it forward from its start.
    expect(rowsPerPage[0]).toBeLessThanOrEqual(42);
    expect(Math.max(...rowsPerPage.slice(1))).toBeLessThanOrEqual(21);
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

  it.each([1, 100])('reads about a page plus two rows per grant chunk for a caller with 9,000 grants (limit %i)', async (limit) => {
    const { db, reads, reset } = countingDb({ fileIdIndex: true });
    const id = (i: number) => `file_grant_${String(i).padStart(4, '0')}`;
    // Every updatedAt is shared by three granted files in different grant chunks.
    const granted = Array.from({ length: 9_000 }, (_, i) =>
      fileRow({ fileId: id(i), ownerId: 'user_carol', tenantId: 'org_b', updatedAt: at(i % 3_000) }));
    await seed(db, [...granted, fileRow({ fileId: 'file_own', ownerId: 'user_alice', updatedAt: at(1_500.5) })],
      granted.map((file, i) => ({ permissionId: `perm_${i}`, fileId: file.fileId, userId: 'user_alice', canRead: true })));
    const expected: string[] = [];
    for (let t = 2_999; t >= 0; t -= 1) {
      expected.push(id(t), id(t + 3_000), id(t + 6_000));
      if (t === 1_501) expected.push('file_own');
    }
    const files = service(db);
    // 100 grant chunks plus the public, shared and own rules.
    const streams = 103;
    const perPage: Array<{ fileRows: number; fileQueries: number; grantQueries: number }> = [];
    const list: Lister = async (ctx, options) => {
      reset();
      const page = await files.listFiles(ctx, options);
      perPage.push({ fileRows: reads.fileRows, fileQueries: reads.fileQueries, grantQueries: reads.grantQueries });
      return page;
    };

    // The smaller grant fixture checks end-to-end traversal. Here multiple pages
    // are enough to measure fan-out while the caller still has thousands of grants.
    const pages = await listAllPages(list, alice, limit, 5, undefined, true);

    expect(pages.flat()).toEqual(expected.slice(0, 5 * limit));
    // Two rows (one or two reads) per stream to find its head, then about two
    // rows and one tie query per listed row, never a full page per
    // grant chunk. Granted rows are confirmed by grant reads of up to 90 IDs:
    // the two lookups, then two per confirmed chunk.
    for (const { fileRows, fileQueries, grantQueries } of perPage) {
      expect(fileRows).toBeLessThanOrEqual(2 * streams + 4 * (limit + 1));
      expect(fileQueries).toBeLessThanOrEqual(2 * streams + 4 * (limit + 1));
      expect(grantQueries).toBeLessThanOrEqual(2 + 2 * (Math.ceil((limit + 1) / 90) + 1));
    }
  }, 30_000);

  // A tied head deleted while the store orders the heads (here, right before
  // the tie query) must not decide the order: rows after it in its stream may
  // sort before the other heads. Order and presence come from one read, so a
  // head created again under its ID (newer) right after that read changes
  // nothing either.
  it.each([
    { rule: 'own', limit: 1, recreated: false },
    { rule: 'own', limit: 2, recreated: false },
    { rule: 'grant', limit: 1, recreated: false },
    { rule: 'grant', limit: 2, recreated: false },
    { rule: 'own', limit: 1, recreated: true },
    { rule: 'own', limit: 2, recreated: true },
    { rule: 'grant', limit: 1, recreated: true },
  ])('lists every unchanged file once when a tied $rule head is deleted during the tie query (limit $limit, re-created after it: $recreated)', async ({ rule, limit, recreated }) => {
    let deleted = false;
    let restored = !recreated;
    const counting = countingDb({
      async beforeFileRead(params) {
        const ids = params.where?.find((clause) => clause.field === 'fileId' && clause.operator === 'in')?.value;
        if (!deleted && params.select && Array.isArray(ids) && ids.includes('file_a')) {
          deleted = true;
          await counting.db.delete({ model: 'files', where: [{ field: 'fileId', operator: 'eq', value: 'file_a' }], namespace: NAMESPACE });
        } else if (deleted && !restored) {
          restored = true;
          await seed(counting.db, [fileRow({ fileId: 'file_a', ...head, updatedAt: at(60) })]);
        }
      },
    });
    const head = rule === 'own'
      ? { ownerId: 'user_alice' }
      : { ownerId: 'user_carol', tenantId: 'org_b' };
    await seed(counting.db, [
      fileRow({ fileId: 'file_a', ...head, updatedAt: at(50) }),
      fileRow({ fileId: 'file_b', ...head, updatedAt: at(50) }),
      fileRow({ fileId: 'file_z', ownerId: 'user_bob', visibility: 'public', updatedAt: at(50) }),
    ], rule === 'grant'
      ? ['file_a', 'file_b'].map((fileId) => ({ permissionId: `perm_${fileId}`, fileId, userId: 'user_alice', canRead: true }))
      : []);
    const files = service(counting.db);

    const pages = await listAllPages((ctx, options) => files.listFiles(ctx, options), alice, limit);

    expect(deleted && restored).toBe(true);
    expect(pages.flat()).toEqual(['file_b', 'file_z']);
  });

  // A store at a locale collation (Postgres `en_US`) or a case-insensitive
  // one orders file IDs unlike code units. Rows of different rules tied on
  // `updatedAt` are merged in the store's order, the order each rule's read
  // resumes in, so no file is skipped or listed twice.
  const collations = [
    { store: 'a locale collation', collation: new Intl.Collator('en-US').compare },
    { store: 'a case-insensitive collation', collation: new Intl.Collator('en-US', { sensitivity: 'base' }).compare },
  ];
  it.each(collations.flatMap((row) => [1, 2, 3].map((limit) => ({ ...row, limit }))))(
    'merges tied files of different rules in the store\'s file-ID order under $store (limit $limit)',
    async ({ collation, limit }) => {
      const { db } = countingDb({ fileIdCollation: collation });
      const own = ['file_a0000000', 'file-c', 'file_C1', 'fileZ'];
      const shared = ['file_B0000000', 'file_b-1', 'file.d', 'filea'];
      // Other private files whose IDs differ from tied heads only in case: a
      // case-insensitive store returns them to the tie read as well.
      const variants = ['FILE_A0000000', 'File_a0000000', 'FILE_b0000000', 'FILE-C', 'FILE_c1', 'FILEZ'];
      await seed(db, [
        ...own.map((fileId) => fileRow({ fileId, ownerId: 'user_alice', updatedAt: at(50) })),
        ...shared.map((fileId) => fileRow({ fileId, ownerId: 'user_bob', visibility: 'public', updatedAt: at(50) })),
        ...variants.map((fileId) => fileRow({ fileId, ownerId: 'user_bob', updatedAt: at(50) })),
        fileRow({ fileId: 'file_older', ownerId: 'user_alice', updatedAt: at(40) }),
      ]);
      const files = service(db);

      const pages = await listAllPages((ctx, options) => files.listFiles(ctx, options), alice, limit);

      expect(pages.flat()).toEqual([...[...own, ...shared].sort(collation), 'file_older']);
    },
  );

  // A store matching `tenantId` and `ownerId` case-insensitively returns rows
  // of tenant `ORG_A` to a caller in `org_a`; the rules drop them.
  async function looseStore(upper: FileRecord[]) {
    const counting = countingDb({ caseInsensitive: ['tenantId', 'ownerId'] });
    await seed(counting.db, [
      ...upper,
      fileRow({ fileId: 'file_org_a_old', ownerId: 'user_bob', tenantId: 'org_a', visibility: 'public', updatedAt: at(1) }),
    ]);
    return counting;
  }
  const upperRow = (fileId: string, updatedAt: string) =>
    fileRow({ fileId, ownerId: 'user_bob', tenantId: 'ORG_A', visibility: 'public', updatedAt });

  it.each([
    { listScanLimit: undefined, tied: false, listCursorKey: LIST_CURSOR_KEY, firstPage: ['file_org_a_old'] },
    { listScanLimit: 5, tied: false, listCursorKey: LIST_CURSOR_KEY, firstPage: [] },
    { listScanLimit: 5, tied: true, listCursorKey: LIST_CURSOR_KEY, firstPage: [] },
    { listScanLimit: 5, tied: true, listCursorKey: undefined, firstPage: [] },
  ])('bounds rejected matches (limit $listScanLimit, tied $tied, key $listCursorKey)', async ({
    listScanLimit,
    tied,
    listCursorKey,
    firstPage,
  }) => {
    const upper = Array.from({ length: 30 }, (_, i) => upperRow(`file_upper_${i}`, at(tied ? 100 : 100 + i)));
    const { db } = await looseStore(upper);
    const files = service(db, { listScanLimit, listCursorKey });
    const hidden = [...new Set(upper.flatMap((file) => [file.fileId, file.updatedAt, file.name]))];
    const list: Lister = async (ctx, options) => {
      const page = await files.listFiles(ctx, options);
      for (const value of hidden) expect(JSON.stringify(page.files)).not.toContain(value);
      expectUndisclosing(page.nextCursor, ['file_org_a_old'], hidden);
      return page;
    };

    const first = await list(alice, { limit: 1 });
    expect(first.files.map((file) => file.fileId)).toEqual(firstPage);
    if (firstPage.length > 0 || !listCursorKey) {
      expect(first.nextCursor).toBeUndefined();
      return;
    }

    expect(first.nextCursor).toMatch(/^lc1\./);
    const pages = await listAllPages(list, alice, 1, 10, first.nextCursor);
    expect(pages.flat()).toEqual(['file_org_a_old']);
  });

  it('continues from the last listed row when an unkeyed page hits the rejected-row budget', async () => {
    const { db } = await looseStore([upperRow('file_rejected', at(50))]);
    const newest = fileRow({ fileId: 'file_newest', ownerId: 'user_alice', updatedAt: at(100) });
    await seed(db, [newest]);
    const files = service(db, { listScanLimit: 1, listCursorKey: undefined });

    const first = await files.listFiles(alice, { limit: 5 });
    expect(first.files.map((file) => file.fileId)).toEqual([newest.fileId]);
    expect(decodeCursor(first.nextCursor!)).toEqual({ fileId: newest.fileId, updatedAt: newest.updatedAt });
    const next = await files.listFiles(alice, { limit: 5, cursor: first.nextCursor });
    expect(next).toEqual({ files: [] });
  });

  it('reads at most listScanLimit plus two pages of rows per request through 10,000 tied rows the rules drop', async () => {
    const upper = Array.from({ length: 10_000 }, (_, i) => upperRow(`file_upper_${String(i).padStart(5, '0')}`, at(100)));
    const { db, reads, reset } = await looseStore(upper);
    const files = service(db, { listScanLimit: 500 });
    const rowsPerPage: number[] = [];

    const pages = await listAllPages(async (ctx, options) => {
      reset();
      const page = await files.listFiles(ctx, options);
      rowsPerPage.push(reads.fileRows);
      expect(page.nextCursor).toMatch(/^lc1\./);
      return page;
    }, alice, 20, 3, undefined, true);

    expect(pages).toEqual([[], [], []]);
    expect(Math.max(...rowsPerPage)).toBeLessThanOrEqual(500 + 2 * 21);
  });
});

describe('listFiles with a custom authorizer (FILE-106)', () => {
  /** Lets the caller read the files `readable` picks, and counts how often it is asked. */
  function countingAuthorizer(readable: (file: FileRecord) => boolean) {
    const asked: string[] = [];
    const authorizer: Authorizer = {
      async canRead(file) {
        asked.push(file.fileId);
        return readable(file);
      },
      async canWrite() { return false; },
      async canDelete() { return false; },
    };
    return { authorizer, asked, take: () => asked.splice(0).length };
  }
  const open = (file: FileRecord) => file.name.startsWith('open');
  /** `count` files of another owner, three per `updatedAt`, in list order; `isOpen` picks the readable ones. */
  function mixedRows(count: number, isOpen: (i: number) => boolean) {
    return Array.from({ length: count }, (_, i) => fileRow({
      fileId: `file_${String(i).padStart(4, '0')}`, ownerId: 'user_bob',
      name: `${isOpen(i) ? 'open' : 'closed'}-${i}.txt`, updatedAt: at(5_000 - Math.floor(i / 3)),
    }));
  }
  const idsOf = (files: FileRecord[]) => files.map((file) => file.fileId);
  const tupleOf = (position: { updatedAt: string; fileId: string }) =>
    Buffer.from(JSON.stringify({ updatedAt: position.updatedAt, fileId: position.fileId })).toString('base64url');

  it('starts only with a key, and lists allowed and granted files once, from older cursors too', async () => {
    const db = memoryAdapter();
    const { authorizer } = countingAuthorizer((file) => file.visibility === 'public');
    await seed(db, [
      fileRow({ fileId: 'file_private', ownerId: 'user_alice', updatedAt: at(11) }),
      ...['file_a', 'file_B'].map((fileId) =>
        fileRow({ fileId, ownerId: 'user_bob', tenantId: 'org_b', visibility: 'public', updatedAt: at(10) })),
      fileRow({ fileId: 'file_granted', ownerId: 'user_bob', updatedAt: at(9) }),
    ], [{ permissionId: 'perm_granted', fileId: 'file_granted', userId: 'user_alice', canRead: true }]);
    const config = {
      database: db,
      storage: { capabilities: { signedDownloadUrls: true } } as any,
      authorizer,
    };
    expect(() => createFileFn(config)).toThrow('listCursorKey is required with a custom authorizer');
    expect(() => service(db, { authorizer, listCursorKey: undefined })).toThrow('listCursorKey is required with a custom authorizer');
    const { services: { files } } = createFileFn({ ...config, listCursorKey: LIST_CURSOR_KEY });

    const list: Lister = async (ctx, options) => {
      const page = await files.listFiles(ctx, options);
      if (page.nextCursor) expect(page.nextCursor).toMatch(/^lc1\./);
      return page;
    };
    // Files sharing one updatedAt list in the store's file-ID order, as with the built-in rules.
    expect(await listAllPages(list, alice, 1)).toEqual([['file_B'], ['file_a'], ['file_granted']]);
    for (const cursor of ['file_B', tupleOf({ fileId: 'file_B', updatedAt: at(10) })]) {
      expect(await listAllPages(list, alice, 20, 200, cursor)).toEqual([['file_a', 'file_granted']]);
    }
    for (const cursor of ['file_a', tupleOf({ fileId: 'file_a', updatedAt: at(10) })]) {
      expect(await listAllPages(list, alice, 20, 200, cursor)).toEqual([['file_granted']]);
    }
  });

  it.each([1, 2, 7, 500].flatMap((listScanLimit) => [1, 5, 100].map((limit) => ({ listScanLimit, limit }))))(
    'asks about at most $listScanLimit files per request and lists every readable one once (limit $limit)',
    async ({ listScanLimit, limit }) => {
      const { db, fileReads, reset } = countingDb();
      const rows = mixedRows(120, (i) => i % 7 === 0 || (i > 60 && i % 2 === 0));
      await seed(db, rows);
      const { authorizer, take } = countingAuthorizer(open);
      const files = service(db, { authorizer, listScanLimit });
      const hidden = rows.filter((row) => !open(row));
      let total = 0;

      const pages = await listAllPages(async (ctx, options) => {
        reset();
        const page = await files.listFiles(ctx, options);
        const asked = take();
        total += asked;
        expect(asked).toBeLessThanOrEqual(listScanLimit);
        // Each read is bounded and resumes by the keyset.
        expect(fileReads.every((read) => read.offset === undefined && read.limit! <= 90)).toBe(true);
        for (const row of hidden) expect(JSON.stringify(page.files)).not.toContain(row.fileId);
        if (page.nextCursor) expect(page.nextCursor).toMatch(/^lc1\./);
        expectUndisclosing(page.nextCursor, [], rows.flatMap((row) => [row.fileId, row.updatedAt, row.name]));
        return page;
      }, alice, limit);

      expect(pages.flat()).toEqual(idsOf(rows.filter(open)));
      // Going on after the last file passed asks again only about the readable
      // file that showed a full page has a next one.
      expect(total).toBeLessThanOrEqual(rows.length + pages.length);
    },
  );

  it.each([{ tied: false }, { tied: true }])('returns empty pages with a sealed cursor through 1,200 unreadable files, 500 at a time by default (tied: $tied)', async ({ tied }) => {
    const { db, reads, reset } = countingDb();
    const rows = mixedRows(1_201, (i) => i === 1_200);
    await seed(db, tied ? rows.map((row) => ({ ...row, updatedAt: at(100) })) : rows);
    const { authorizer, take } = countingAuthorizer(open);
    const files = service(db, { authorizer });
    const asked: number[] = [];

    const pages = await listAllPages(async (ctx, options) => {
      reset();
      const page = await files.listFiles(ctx, options);
      asked.push(take());
      // The files asked about, plus at most two read-ahead batches of 90.
      expect(reads.fileRows).toBeLessThanOrEqual(500 + 2 * 90);
      expect(reads.grantQueries).toBeLessThanOrEqual(2 * reads.fileQueries);
      return page;
    }, alice, 20);

    expect(pages).toEqual([[], [], ['file_1200']]);
    expect(asked).toEqual([500, 500, 201]);
  });

  it('issues cursors of one length whatever the ID of the file a page ended on', async () => {
    const lengths = new Set<number>();
    for (const fileId of ['f', 'file_0000', 'f'.repeat(240), '\u6587'.repeat(256), '"'.repeat(256)]) {
      const { db } = countingDb();
      await seed(db, [fileRow({ fileId, ownerId: 'user_bob', updatedAt: at(2) }), fileRow({ fileId: 'file_next', ownerId: 'user_bob', updatedAt: at(1) })]);
      const files = service(db, { authorizer: countingAuthorizer((file) => file.fileId === 'file_next').authorizer, listScanLimit: 1 });
      const { nextCursor } = await files.listFiles(alice, {});
      lengths.add(nextCursor!.length);
      expect(idsOf((await files.listFiles(alice, { cursor: nextCursor })).files)).toEqual(['file_next']);
    }
    expect(lengths.size).toBe(1);
  });

  it('resumes after an unreadable file that has been deleted since', async () => {
    const { db } = countingDb();
    const rows = mixedRows(8, (i) => i > 3);
    await seed(db, rows);
    const files = service(db, { authorizer: countingAuthorizer(open).authorizer, listScanLimit: 4 });
    const first = await files.listFiles(alice, { limit: 10 });
    expect(first.files).toEqual([]);
    await db.delete({ model: 'files', where: [{ field: 'fileId', operator: 'eq', value: 'file_0003' }], namespace: NAMESPACE });

    const next = await files.listFiles(alice, { limit: 10, cursor: first.nextCursor });

    expect(idsOf(next.files)).toEqual(['file_0004', 'file_0005', 'file_0006', 'file_0007']);
  });

  it('counts the file an older cursor names, and resumes only at one the caller can read', async () => {
    const { db } = countingDb();
    const rows = mixedRows(12, (i) => i % 2 === 1);
    await seed(db, rows);
    const { authorizer, take } = countingAuthorizer(open);
    const files = service(db, { authorizer, listScanLimit: 4 });
    const page = async (cursor?: string) => {
      const result = await files.listFiles(alice, { limit: 10, cursor });
      const asked = take();
      expect(asked).toBeLessThanOrEqual(4);
      return idsOf(result.files);
    };

    for (const cursor of ['file_0005', tupleOf(rows[5])]) {
      expect(await page(cursor)).toEqual(['file_0007']);
    }
    // One of the budget goes to the lookup whether the file is unreadable,
    // missing, or not at the tuple's position, so all give one and the same page.
    const closed = rows[6];
    for (const cursor of [
      closed.fileId,
      tupleOf(closed),
      'file_missing',
      tupleOf({ fileId: 'file_missing', updatedAt: closed.updatedAt }),
      tupleOf({ fileId: 'file_0005', updatedAt: closed.updatedAt }),
    ]) {
      expect(await page(cursor)).toEqual(['file_0001']);
    }
  });

  it.each(['file_0001', 'file_0002', 'file_missing'])('goes on from an older cursor (%s) that used a budget of one', async (cursor) => {
    const { db } = countingDb();
    const rows = mixedRows(5, (i) => i % 2 === 1);
    await seed(db, rows);
    const { authorizer, take } = countingAuthorizer(open);
    const files = service(db, { authorizer, listScanLimit: 1 });

    const pages = await listAllPages(async (ctx, options) => {
      const result = await files.listFiles(ctx, options);
      expect(take()).toBeLessThanOrEqual(1);
      return result;
    }, alice, 10, 20, cursor);

    expect(pages.flat()).toEqual(cursor === 'file_0001' ? ['file_0003'] : ['file_0001', 'file_0003']);
  });

  it.each([
    { input: 'a file ID holding NUL', cursor: 'file_\u00000' },
    { input: 'a tuple file ID holding NUL', cursor: tupleOf({ fileId: 'file_\u0000', updatedAt: at(5_000) }) },
    { input: 'a tuple updatedAt holding NUL', cursor: tupleOf({ fileId: 'file_0000', updatedAt: `${at(5_000)}\u0000` }) },
    { input: 'a lone surrogate', cursor: 'file_\ud800' },
    { input: 'an oversized file ID', cursor: 'f'.repeat(257) },
    { input: 'a tuple that is no date', cursor: tupleOf({ fileId: 'file_0000', updatedAt: 'not a date' }) },
    { input: 'a sealed prefix alone', cursor: 'lc1.' },
    { input: 'a tuple behind the sealed prefix', cursor: `lc1.${tupleOf({ fileId: 'file_0000', updatedAt: at(5_000) })}` },
  ])('lists from the start for $input', async ({ cursor }) => {
    const { db } = countingDb({ refuseNul: true });
    const rows = mixedRows(4, () => true);
    await seed(db, rows);
    const files = service(db, { authorizer: countingAuthorizer(open).authorizer });
    expect(idsOf((await files.listFiles(alice, { cursor })).files)).toEqual(idsOf(rows));
  });

  it.each([1, 2, 3])('pages in the order of a store at a locale collation (scan limit %i)', async (listScanLimit) => {
    const collation = new Intl.Collator('en-US').compare;
    const { db } = countingDb({ fileIdCollation: collation });
    const ids = ['file_a', 'file_B', 'file-c', 'file_C1', 'fileZ', 'file.d', 'filea'];
    await seed(db, ids.map((fileId, i) =>
      fileRow({ fileId, ownerId: 'user_bob', name: i % 3 === 0 ? 'closed' : 'open', updatedAt: at(50) })));
    const files = service(db, { authorizer: countingAuthorizer(open).authorizer, listScanLimit });

    const pages = await listAllPages((ctx, options) => files.listFiles(ctx, options), alice, 2);

    expect(pages.flat()).toEqual(ids.filter((_, i) => i % 3 !== 0).sort(collation));
  });

  it('does not list a file created again under a granted ID', async () => {
    let swapped = false;
    const counting = countingDb({
      async beforeFileRead() {
        if (swapped) return;
        swapped = true;
        for (const model of ['files', 'filePermissions']) {
          await counting.db.delete({ model, where: [{ field: 'fileId', operator: 'eq', value: 'file_x' }], namespace: NAMESPACE });
        }
        await seed(counting.db, [fileRow({ fileId: 'file_x', ownerId: 'user_dave', tenantId: 'org_b', updatedAt: at(30) })]);
      },
    });
    await seed(counting.db, ['file_x', 'file_y'].map((fileId) =>
      fileRow({ fileId, ownerId: 'user_carol', updatedAt: at(20) })),
    ['file_x', 'file_y'].map((fileId) => ({ permissionId: `perm_${fileId}`, fileId, userId: 'user_alice', canRead: true })));
    const files = service(counting.db, { authorizer: countingAuthorizer(() => false).authorizer });

    const page = await files.listFiles(alice, {});

    expect(swapped).toBe(true);
    expect(idsOf(page.files)).toEqual(['file_y']);
    expect(page.nextCursor).toBeUndefined();
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects listScanLimit %s', (listScanLimit) => {
    const { authorizer } = countingAuthorizer(open);
    expect(() => service(memoryAdapter(), { authorizer, listScanLimit })).toThrow('listScanLimit must be a positive integer');
  });
});

describe('listFiles over updatedAt values stored in another form (FILE-99)', () => {
  // The Python server writes `isoformat()` (`+00:00`, microseconds) to the
  // same files model. Such rows sort by their stored string; a cursor resumes
  // from its row's own string, so paging never reads that row again.
  // Desc by string: '.123Z' > '.123456+00:00' > '.123+00:00' > '.000Z' > '+00:00'.
  const rows = [
    { fileId: 'file_new', updatedAt: '2026-03-20T00:01:41.000Z' },
    { fileId: 'file_canon', updatedAt: '2026-03-20T00:01:40.123Z' },
    { fileId: 'file_micro_a', updatedAt: '2026-03-20T00:01:40.123456+00:00' },
    { fileId: 'file_micro_b', updatedAt: '2026-03-20T00:01:40.123456+00:00' },
    { fileId: 'file_offset', updatedAt: '2026-03-20T00:01:40.123+00:00' },
    { fileId: 'file_canon_zero', updatedAt: '2026-03-20T00:01:40.000Z' },
    { fileId: 'file_nofrac', updatedAt: '2026-03-20T00:01:40+00:00' },
    { fileId: 'file_old', updatedAt: '2026-03-20T00:01:39.999Z' },
  ];
  const order = rows.map((row) => row.fileId);

  async function mixedStore() {
    const { db } = countingDb();
    await seed(db, rows.map((row) => fileRow({ ...row, ownerId: 'user_alice' })));
    return db;
  }

  it.each([1, 3])('pages through mixed timestamp forms once (limit %i)', async (limit) => {
    const files = service(await mixedStore());
    const pages = await listAllPages((ctx, page) => files.listFiles(ctx, page), alice, limit, 50);
    expect(pages.flat()).toEqual(order);
  });

  it('resumes strictly after a noncanonical row from its tuple or legacy cursor', async () => {
    const files = service(await mixedStore());
    const after = 'file_micro_a';
    const { updatedAt } = rows.find((row) => row.fileId === after)!;
    const tuple = Buffer.from(JSON.stringify({ updatedAt, fileId: after })).toString('base64url');

    for (const cursor of [tuple, after]) {
      const page = await files.listFiles(alice, { cursor, limit: 20 });
      expect(page.files.map((file) => file.fileId)).toEqual(order.slice(3));
    }
  });

  // An ICU or UCA collation (Postgres ICU, MySQL `utf8mb4_0900_ai_ci`) puts
  // `.` before `+`, unlike code units, so `…40+00:00` sorts after `…40.000Z`
  // there. Rows of one second in both forms, split across the own,
  // tenant-public and granted rules, list once each in the store's order.
  const sameSecond = [
    { fileId: 'file_own_41_nofrac', ownerId: 'user_alice', updatedAt: '2026-03-20T00:01:41+00:00' },
    { fileId: 'file_pub_41_zero', ownerId: 'user_bob', visibility: 'public' as const, updatedAt: '2026-03-20T00:01:41.000Z' },
    { fileId: 'file_grant_41_zero', ownerId: 'user_carol', tenantId: 'org_b', updatedAt: '2026-03-20T00:01:41.000Z' },
    { fileId: 'file_pub_40_nofrac', ownerId: 'user_bob', visibility: 'public' as const, updatedAt: '2026-03-20T00:01:40+00:00' },
    { fileId: 'file_grant_40_nofrac', ownerId: 'user_carol', tenantId: 'org_b', updatedAt: '2026-03-20T00:01:40+00:00' },
    { fileId: 'file_bob_40_nofrac', ownerId: 'user_bob', updatedAt: '2026-03-20T00:01:40+00:00' },
    { fileId: 'file_pub_40_canon', ownerId: 'user_bob', visibility: 'public' as const, updatedAt: '2026-03-20T00:01:40.123Z' },
    { fileId: 'file_own_40_micro', ownerId: 'user_alice', updatedAt: '2026-03-20T00:01:40.123456+00:00' },
    { fileId: 'file_own_40_zero', ownerId: 'user_alice', updatedAt: '2026-03-20T00:01:40.000Z' },
    { fileId: 'file_own_39', ownerId: 'user_alice', updatedAt: '2026-03-20T00:01:39.999Z' },
  ];
  const granted = ['file_grant_41_zero', 'file_grant_40_nofrac'];
  const icu = new Intl.Collator('en-US').compare;
  const codeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const storeOrder = (compare: (a: string, b: string) => number) => [...sameSecond]
    .sort((a, b) => compare(b.updatedAt, a.updatedAt) || compare(a.fileId, b.fileId))
    .map((row) => row.fileId);
  it.each([
    { store: 'code-unit order', compare: codeUnits },
    { store: 'an ICU collation', compare: icu },
  ].flatMap((store) => [1, 3].map((limit) => ({ ...store, limit }))))(
    'lists mixed timestamp forms once in $store (limit $limit)',
    async ({ compare, limit }) => {
      const collation = compare === icu ? { fileIdCollation: icu, updatedAtCollation: icu } : {};
      const { db } = countingDb(collation);
      await seed(db, sameSecond.map((row) => fileRow(row)), granted.map((fileId) => ({
        permissionId: `perm_${fileId}`, fileId, userId: 'user_alice', canRead: true,
      })));
      const files = service(db);

      const pages = await listAllPages((ctx, page) => files.listFiles(ctx, page), alice, limit, 50);

      expect(pages.flat()).toEqual(storeOrder(compare).filter((id) => id !== 'file_bob_40_nofrac'));
    },
  );
});

describe('sealed list cursors (FILE-99)', () => {
  const bob: FileProviderContext = { principalId: 'user_bob', tenantId: 'org_a' };

  /** Two false matches followed by two readable rows. */
  async function sealedStart() {
    const { db } = countingDb({ caseInsensitive: ['tenantId'] });
    await seed(db, ['file_no_1', 'file_no_2', 'file_ok_1', 'file_ok_2'].map((fileId, i) =>
      fileRow({
        fileId, ownerId: 'user_bob', tenantId: i < 2 ? 'ORG_A' : 'org_a',
        visibility: 'public', updatedAt: at(10 - i),
      })));
    const files = service(db, { listScanLimit: 2 });
    const first = await files.listFiles(alice, { limit: 5 });
    expect(first.files).toEqual([]);
    return { db, files, cursor: first.nextCursor! };
  }

  it.each([false, true])('resumes from the sealed position (anchor removed: %s)', async (removeAnchor) => {
    const { db, files, cursor } = await sealedStart();
    expect(cursor).toMatch(/^lc1\./);
    expectUndisclosing(cursor, [], ['file_no_1', 'file_no_2', at(9), at(10)]);
    if (removeAnchor) {
      await db.delete({ model: 'files', where: [{ field: 'fileId', operator: 'eq', value: 'file_no_2' }], namespace: NAMESPACE });
    }
    const next = await files.listFiles(alice, { limit: 5, cursor });
    expect(next.files.map((file) => file.fileId)).toEqual(['file_ok_1', 'file_ok_2']);
  });

  describe('without a global Web Crypto (Node 18)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('seals and resumes with node:crypto', async () => {
      vi.stubGlobal('crypto', undefined);
      expect(globalThis.crypto).toBeUndefined();
      const sealer = createListCursorSealer(LIST_CURSOR_KEY);
      const sealed = await sealer.seal({ updatedAt: at(9), fileId: 'file_no_2' }, 'binding');
      expect(await sealer.open(sealed, 'binding')).toEqual({ updatedAt: at(9), fileId: 'file_no_2' });

      const { files, cursor } = await sealedStart();
      expect(cursor.startsWith('lc1.')).toBe(true);
      const next = await files.listFiles(alice, { limit: 5, cursor });
      expect(next.files.map((file) => file.fileId)).toEqual(['file_ok_1', 'file_ok_2']);
    });
  });

  it('opens with the same key given as bytes', async () => {
    const { db, cursor } = await sealedStart();
    const bytesKeyed = service(db, { listScanLimit: 2, listCursorKey: new TextEncoder().encode(LIST_CURSOR_KEY) });
    const next = await bytesKeyed.listFiles(alice, { limit: 5, cursor });
    expect(next.files.map((file) => file.fileId)).toEqual(['file_ok_1', 'file_ok_2']);
  });

  it.each([
    { change: 'another caller', ctx: bob, mutate: (cursor: string) => cursor, key: LIST_CURSOR_KEY },
    { change: 'another tenant', ctx: { ...alice, tenantId: 'org_b' }, mutate: (cursor: string) => cursor, key: LIST_CURSOR_KEY },
    { change: 'another key', ctx: alice, mutate: (cursor: string) => cursor, key: 'test-list-cursor-key-rotated-for-tests' },
    {
      change: 'a changed byte',
      ctx: alice,
      mutate: (cursor: string) => `${cursor.slice(0, -2)}${cursor.endsWith('AA') ? 'AB' : 'AA'}`,
      key: LIST_CURSOR_KEY,
    },
    { change: 'a cut cursor', ctx: alice, mutate: (cursor: string) => cursor.slice(0, 20), key: LIST_CURSOR_KEY },
    { change: 'noncanonical encoding', ctx: alice, mutate: (cursor: string) => `${cursor}=`, key: LIST_CURSOR_KEY },
  ])('lists from the start for a sealed cursor used by $change', async ({ ctx, mutate, key }) => {
    const { db, cursor } = await sealedStart();
    const files = service(db, { listScanLimit: 2, listCursorKey: key });
    const fresh = await files.listFiles(ctx, { limit: 5 });

    const page = await files.listFiles(ctx, { limit: 5, cursor: mutate(cursor) });

    expect(page.files).toEqual(fresh.files);
    expect(page.files).toEqual([]);
  });

  it('accepts an unkeyed built-in host and rejects a short configured key', () => {
    const config = { database: memoryAdapter(), storage: { capabilities: { signedDownloadUrls: true } } as any };
    expect(() => createFileFn(config)).not.toThrow();
    expect(() => createFileFn({ ...config, listCursorKey: 'test-key-too-short' }))
      .toThrow('listCursorKey must be at least 32 bytes');
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects listScanLimit %s', (listScanLimit) => {
    expect(() => service(memoryAdapter(), { listScanLimit })).toThrow('listScanLimit must be a positive integer');
  });
});

describe('listFiles with grants read before the file rows (FILE-99)', () => {
  // The grant lookup runs first. Between it and the file reads, granted
  // file_x is deleted (with its grant) and another owner in another tenant
  // creates a private file under the same ID. Its row must not be listed or
  // anchor a cursor through the old grant. From a legacy cursor the swap can
  // also come after the anchor's grant was confirmed (`swapAtRead` 2, before
  // the page's first read): that confirmation is the old row's, not the new.
  it.each([
    { path: 'the built-in rules', options: {}, cursor: undefined },
    { path: 'the built-in rules, listScanLimit 1', options: { listScanLimit: 1 }, cursor: undefined },
    { path: 'the built-in rules, listScanLimit 1, no key', options: { listScanLimit: 1, listCursorKey: undefined }, cursor: undefined },
    { path: 'a revoked first row with a key', options: { listScanLimit: 1 }, cursor: undefined, revokedAt: at(25) },
    {
      path: 'a revoked first row without a key',
      options: { listScanLimit: 1, listCursorKey: undefined },
      cursor: undefined, revokedAt: at(25), expected: [],
    },
    { path: 'from a legacy cursor', options: {}, cursor: 'file_x' },
    { path: 'from an unkeyed legacy cursor', options: { listCursorKey: undefined }, cursor: 'file_x' },
    { path: 'swapped after a legacy anchor', options: {}, cursor: 'file_x', swapAtRead: 2 },
  ])('never lists or resumes from a re-created file through a revoked grant ($path)', async ({ options, cursor, swapAtRead = 1, revokedAt = at(1), expected = ['file_y'] }) => {
    let swapped = false;
    let fileReads = 0;
    const counting = countingDb({
      async beforeFileRead() {
        if (swapped || ++fileReads < swapAtRead) return;
        swapped = true;
        const { db } = counting;
        await db.delete({ model: 'files', where: [{ field: 'fileId', operator: 'eq', value: 'file_x' }], namespace: NAMESPACE });
        await db.delete({ model: 'filePermissions', where: [{ field: 'fileId', operator: 'eq', value: 'file_x' }], namespace: NAMESPACE });
        await seed(db, [fileRow({
          fileId: 'file_x', ownerId: 'user_dave', tenantId: 'org_b',
          updatedAt: revokedAt, metadata: { detail: 'recreated private file' },
        })]);
      },
    });
    await seed(counting.db, [
      fileRow({ fileId: 'file_x', ownerId: 'user_carol', updatedAt: at(30) }),
      fileRow({ fileId: 'file_y', ownerId: 'user_carol', updatedAt: at(20) }),
    ], ['file_x', 'file_y'].map((fileId) => ({ permissionId: `perm_${fileId}`, fileId, userId: 'user_alice', canRead: true })));
    const files = service(counting.db, options);
    const perPage: number[] = [];

    const pages = await listAllPages(async (ctx, options) => {
      counting.reset();
      const page = await files.listFiles(ctx, options);
      perPage.push(counting.reads.grantQueries);
      const hidden = ['file_x', revokedAt, 'recreated private file'];
      for (const value of hidden) expect(JSON.stringify(page.files)).not.toContain(value);
      if (page.nextCursor && !page.nextCursor.startsWith('lc1.')) {
        expect(decodeCursor(page.nextCursor)).toEqual({ fileId: 'file_y', updatedAt: at(20) });
      }
      expectUndisclosing(page.nextCursor, page.files.map((file) => file.fileId), hidden);
      return page;
    }, alice, 2, 10, cursor);

    expect(swapped).toBe(true);
    expect(pages.flat()).toEqual(expected);
    // The two grant lookups, then two grant reads (to the caller, to its
    // tenant) per confirmation: the page's granted rows, and a legacy anchor.
    expect(Math.max(...perPage)).toBeLessThanOrEqual(cursor ? 6 : 4);
  });
});

describe('files schema list indexes (FILE-99)', () => {
  /** A read's filter and order, e.g. `ownerId eq, tenantId eq, updatedAt lt | updatedAt desc, fileId desc`. */
  function readShape(read: FileRead): string {
    const where = (read.where ?? []).map((clause) => `${clause.field} ${clause.operator}`).join(', ');
    const order = (read.orderBy ?? []).map((by) => `${by.field} ${by.direction}`).join(', ');
    return `${where} | ${order}`;
  }

  it('reads files only in shapes the list indexes serve without a sort, each with a limit', async () => {
    const { db, fileReads, reset } = countingDb();
    await seed(db, [
      ...Array.from({ length: 30 }, (_, i) =>
        fileRow({ fileId: `file_own_${i}`, ownerId: 'user_alice', updatedAt: at(i < 20 ? 90 : 100 + i) })),
      ...Array.from({ length: 30 }, (_, i) =>
        fileRow({ fileId: `file_public_${i}`, ownerId: 'user_bob', visibility: 'public', updatedAt: at(i < 20 ? 90 : 50 + i) })),
      fileRow({ fileId: 'file_shared', ownerId: 'user_bob', visibility: 'shared', updatedAt: at(90) }),
      fileRow({ fileId: 'file_granted', ownerId: 'user_carol', tenantId: 'org_b', updatedAt: at(90) }),
    ], [{ permissionId: 'perm_1', fileId: 'file_granted', userId: 'user_alice', canRead: true }]);
    reset();
    const files = service(db);
    const pages = await listAllPages((ctx, options) => files.listFiles(ctx, options), alice, 3);
    expect(pages.flat()).toHaveLength(62);

    const keyset = [
      // From the start and past an `updatedAt` group: a backward index scan.
      ['', 'updatedAt desc, fileId desc'],
      ['updatedAt lt', 'updatedAt desc, fileId desc'],
      // Inside an `updatedAt` group: a forward index scan from the cursor.
      ['updatedAt eq, fileId gt', 'fileId asc'],
    ];
    const rules = ['tenantId eq, visibility eq', 'ownerId eq, tenantId eq', 'fileId in'];
    const served = new Set(rules.flatMap((rule) => keyset.map(([where, order]) =>
      `${[rule, where].filter(Boolean).join(', ')} | ${order}`)));
    // Tied heads of different rules, ordered by the store: at most
    // LIST_GRANT_CHUNK rows read by their unique file IDs, then sorted.
    served.add('fileId in | updatedAt desc, fileId asc');
    const shapes = new Set(fileReads.map(readShape));
    expect([...shapes].filter((shape) => !served.has(shape))).toEqual([]);
    expect(shapes).toContain('fileId in | updatedAt desc, fileId asc');
    expect(fileReads.every((read) => typeof read.limit === 'number' && read.limit <= 4)).toBe(true);
    // Resuming is by the keyset only, never a positional offset.
    expect(fileReads.every((read) => read.offset === undefined)).toBe(true);

    // Each rule's equality prefix leads an index ending in (updatedAt, fileId).
    const indexes = getSchema().schemas.find((table) => table.modelName === 'files')!.indexes!;
    for (const prefix of [['tenantId', 'visibility'], ['ownerId', 'tenantId']]) {
      expect(indexes.map((index) => index.fields)).toContainEqual([...prefix, 'updatedAt', 'fileId']);
    }
  });

  it('declares indexes that serve the list order for each read', () => {
    const files = getSchema({ namespace: 'ns' }).schemas.find((table) => table.modelName === 'files')!;
    expect(files.indexes).toEqual(expect.arrayContaining([
      { name: 'ns_files_tenant_list_idx', fields: ['tenantId', 'visibility', 'updatedAt', 'fileId'] },
      { name: 'ns_files_owner_list_idx', fields: ['ownerId', 'tenantId', 'updatedAt', 'fileId'] },
    ]));
  });
});
