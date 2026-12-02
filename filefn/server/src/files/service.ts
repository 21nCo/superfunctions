import type { Adapter, WhereClause } from '@superfunctions/db';
import { getStorageCapabilities, type StorageAdapter } from '@superfunctions/storage';
import type { FileProviderContext } from '@superfunctions/files';
import type { FileFnEventEmitter } from '../events.js';
import type { Logger } from '../observability/logger.js';
import { FILE_DELETED_CLAIM, type QuotaProvider } from '../upload-sessions/service.js';
import { resolveArtifactStorageTarget, resolveStorageTarget, type PolicyRegistry } from '../policies.js';
import { contentTypeEssence, isInlineSafeContentType, signedDownloadConstraints } from '../download-headers.js';
import * as errors from '../errors.js';
import { createFileDeletedEvent } from '../events.js';
import { artifactSourceOf } from '../processing/client-artifacts.js';
import {
  DISPLACED_OBJECT_KIND,
  PROCESSING_RUN_KIND,
  UPLOAD_INTENT_KIND,
  recordedStorageTarget,
} from '../processing/service.js';
import { findReferencedStorageRefs, parseStorageRef, storageRef } from '../storage-references.js';
import { createImportObject } from './import.js';
import { isGrantExpired } from '../authz/grant-expiry.js';
import { isAnonymousContext, isFileOwner } from '../authz/ownership.js';

/** Kinds of the rows recording an artifact object no artifact row names (see the processing service). */
const RECORD_KINDS = [DISPLACED_OBJECT_KIND, UPLOAD_INTENT_KIND];

export interface FileRecord {
  fileId: string;
  currentVersionId: string;
  ownerId: string;
  tenantId: string | null;
  visibility: 'private' | 'shared' | 'public';
  policy: string;
  mimeType: string;
  size: number;
  name: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface FileVersionRecord {
  versionId: string;
  fileId: string;
  storageKey: string;
  mimeType: string;
  size: number;
  checksumSha256Base64: string | null;
  createdAt: string;
}

interface FileArtifactRecord {
  artifactId: string;
  fileId: string;
  versionId: string;
  kind: string;
  storageKey: string;
  mimeType: string;
  size?: number | null;
  createdAt?: string;
  metadata?: Record<string, unknown>;
}

interface UploadSessionRecord {
  uploadSessionId: string;
  status: 'pending' | 'in_progress' | 'completing' | 'publishing' | 'completed' | 'aborted' | 'refused' | 'expired';
  completionPublication?: (Record<string, unknown> & { fileDeleted?: boolean }) | null;
  policy: string;
  uploadMode: string;
  storageKey: string;
  storageUploadId: string | null;
}

interface UploadPartRecord {
  partNumber: number;
}

interface FilePermissionGrantRecord {
  fileId: string;
  userId?: string;
  tenantId?: string | null;
  canRead?: boolean;
  canShare?: boolean;
  expiresAt?: string | null;
}

export interface Authorizer {
  canRead(file: FileRecord, ctx: FileProviderContext): Promise<boolean>;
  canWrite(file: FileRecord, ctx: FileProviderContext): Promise<boolean>;
  canDelete(file: FileRecord, ctx: FileProviderContext): Promise<boolean>;
}

export interface FileServiceConfig {
  db: Adapter;
  storage: StorageAdapter;
  policies?: Pick<PolicyRegistry, 'get'>;
  events: FileFnEventEmitter;
  logger?: Logger;
  quota?: QuotaProvider;
  authorizer?: Authorizer;
  namespace?: string;
  signedUrlTtlSeconds?: number;
  /**
   * With a custom `authorizer`, the most rows one `listFiles` call hands to it;
   * with the built-in rules, the store rows it skips before ending the page
   * at the end of an `updatedAt` group (default 500). See
   * `FileFnConfig.listScanLimit`.
   */
  listScanLimit?: number;
  /** The database the host passed, before FileFn's wrappers (default `db`); see `createFileCommitLock`. */
  databaseIdentity?: object;
}

interface CursorTuple {
  updatedAt: string;
  fileId: string;
}

/**
 * A list position: after `(updatedAt, fileId)` in list order, then past `skip`
 * more rows of that `updatedAt` group. A cursor carries `skip` only when a
 * custom authorizer's scan stopped inside a group after rows it denied, so the
 * cursor names a file the caller listed (or the group start, an empty file ID)
 * and never a denied one.
 */
interface ListPosition extends CursorTuple {
  skip: number;
}

/** A list cursor with the `updatedAt` bound the store query starts from. */
interface ListCursor extends ListPosition {
  /** `updatedAt` as a UTC ISO string, the form FileFn stores, for the store's comparison. */
  bound: string;
}

/** Rows `listFiles` hands a custom authorizer per call unless `listScanLimit` says otherwise. */
export const DEFAULT_LIST_SCAN_LIMIT = 500;

export type FileReadResult = FileRecord & {
  versionId?: string;
  versionCreatedAt?: string;
  checksumSha256Base64?: string | null;
  storageKey?: string;
};

type RenderIntent = 'thumbnail' | 'preview' | 'full' | 'download';
type RenderState = 'ready' | 'processing' | 'pending-local' | 'unsupported';
type RenderPlaceholderKind = 'generic-file' | 'pdf-processing' | 'unsupported-preview';

interface RenderDescriptor {
  fileId: string;
  versionId: string;
  intent: RenderIntent;
  state: RenderState;
  mimeType: string;
  name: string;
  size: number;
  source:
    | {
        mode: 'artifact';
        artifactId: string;
        artifactKind: string;
        url: string;
        headers?: Record<string, string>;
      }
    | {
        mode: 'original';
        url: string;
        headers?: Record<string, string>;
      }
    | {
        mode: 'placeholder';
        placeholderKind: RenderPlaceholderKind;
      };
  warnings?: string[];
}

function createDefaultAuthorizer(): Authorizer {
  return {
    async canRead(file, ctx) {
      if (file.visibility === 'public') return true;
      if (isFileOwner(file, ctx)) return true;
      if (file.visibility === 'shared' && file.tenantId && file.tenantId === ctx.tenantId) return true;
      return false;
    },
    async canWrite(file, ctx) {
      return isFileOwner(file, ctx);
    },
    async canDelete(file, ctx) {
      return isFileOwner(file, ctx);
    },
  };
}

/**
 * List order is `updatedAt` newest first, then file ID ascending as the store
 * orders the `fileId` column. FileFn compares the stored `updatedAt` strings
 * itself (the uniform UTC ISO form it writes sorts the same under any
 * collation) and leaves file IDs to the store, whose collation may differ from
 * code-unit order (Postgres at a locale collation, a case-insensitive one).
 */
function compareUpdatedAt(a: string, b: string): number {
  if (a === b) return 0;
  return a > b ? -1 : 1;
}

function encodeCursor(position: CursorTuple & { skip?: number }): string {
  const tuple: CursorTuple & { skip?: number } = { updatedAt: position.updatedAt, fileId: position.fileId };
  if (position.skip) tuple.skip = position.skip;
  return Buffer.from(JSON.stringify(tuple), 'utf8').toString('base64url');
}

function positionOf(file: FileRecord): CursorTuple {
  return { updatedAt: file.updatedAt, fileId: file.fileId };
}

/** The cursor at `position`, or null when its `updatedAt` is not a date. */
function toListCursor(position: ListPosition): ListCursor | null {
  const ts = Date.parse(position.updatedAt);
  if (!Number.isFinite(ts)) return null;
  return { ...position, bound: new Date(ts).toISOString() };
}

/** Longest file ID a list cursor may name; longer ones are not file IDs FileFn writes. */
const MAX_CURSOR_FILE_ID_LENGTH = 256;

/**
 * Whether a list cursor's file ID can be bound in a store query: at most
 * `MAX_CURSOR_FILE_ID_LENGTH` characters, none of them a control character
 * (Postgres refuses NUL in text). A cursor naming anything else lists from
 * the start, as a cursor naming no file always has.
 */
function isCursorFileId(value: string): boolean {
  return value.length <= MAX_CURSOR_FILE_ID_LENGTH && !/\p{Cc}/u.test(value);
}

function tryParseCursor(cursor: string): ListCursor | null {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<ListPosition>;
    const skip = decoded?.skip ?? 0;
    if (
      decoded && typeof decoded.updatedAt === 'string' && typeof decoded.fileId === 'string'
      && isCursorFileId(decoded.fileId) && decoded.updatedAt.length <= 64
      && Number.isSafeInteger(skip) && skip >= 0
    ) {
      // A tuple whose date does not parse falls through to the legacy lookup,
      // which finds no file and lists from the start.
      return toListCursor({ updatedAt: decoded.updatedAt, fileId: decoded.fileId, skip });
    }
  } catch {
    // Fall through for legacy/plain cursor support.
  }
  return null;
}

/**
 * The cursor just past every file updated at `updatedAt` (and after every
 * newer one): one millisecond earlier with an empty file ID, which sorts before
 * every file ID. A scan that stopped at the end of an `updatedAt` group resumes
 * here, so its cursor need not name the last file scanned.
 */
function cursorPastTimestamp(updatedAt: string): string | undefined {
  const ts = Date.parse(updatedAt);
  if (!Number.isFinite(ts)) return undefined;
  return encodeCursor({ updatedAt: new Date(ts - 1).toISOString(), fileId: '' });
}

/** Most file IDs one `fileId in` filter binds (D1 binds at most 100 parameters per statement). */
const LIST_GRANT_CHUNK = 90;

/**
 * The files matching one store filter, read in list order from a position in
 * bounded batches. `position` is where the next read starts; while `inGroup`,
 * rows of its `updatedAt` group after its file ID (and past `skip` more) may
 * remain.
 */
interface ListStream {
  where: WhereClause[];
  buffer: FileRecord[];
  position: CursorTuple | null;
  inGroup: boolean;
  skip: number;
  done: boolean;
}

/** One built-in rule's store filter; a grant rule's stream starts with a small batch. */
interface ListRule {
  where: WhereClause[];
  grant: boolean;
}

function listStream(where: WhereClause[], cursor: ListCursor | null, skip = cursor?.skip ?? 0): ListStream {
  return {
    where,
    buffer: [],
    position: cursor ? { updatedAt: cursor.bound, fileId: cursor.fileId } : null,
    inGroup: cursor !== null,
    skip,
    done: false,
  };
}

function proxyPartKey(storageKey: string, partNumber: number): string {
  return `${storageKey}.part${partNumber}`;
}

function isImageMimeType(mimeType: string): boolean {
  return mimeType.startsWith('image/');
}

function isPdfMimeType(mimeType: string): boolean {
  return mimeType === 'application/pdf';
}

function isMediaPreviewMimeType(mimeType: string): boolean {
  return mimeType.startsWith('audio/') || mimeType.startsWith('video/');
}

function selectArtifactByKind(
  artifacts: FileArtifactRecord[],
  preferredKinds: string[],
): FileArtifactRecord | null {
  for (const kind of preferredKinds) {
    const found = artifacts.find((artifact) => artifact.kind === kind);
    if (found) {
      return found;
    }
  }
  return null;
}

export function createFileService(config: FileServiceConfig) {
  const {
    db,
    storage,
    policies,
    events,
    logger,
    quota,
    authorizer = createDefaultAuthorizer(),
    namespace = 'filefn',
    signedUrlTtlSeconds = 900,
    listScanLimit = DEFAULT_LIST_SCAN_LIMIT,
  } = config;
  const usesBuiltInReadRules = config.authorizer === undefined;

  if (!Number.isSafeInteger(listScanLimit) || listScanLimit < 1) {
    throw new TypeError('listScanLimit must be a positive integer');
  }

  async function getReadableGrantFileIds(ctx: FileProviderContext): Promise<Set<string>> {
    if (!ctx.principalId) {
      return new Set<string>();
    }

    const findMany = (db as Partial<Adapter>).findMany;
    if (typeof findMany !== 'function') {
      return new Set<string>();
    }

    const grants: FilePermissionGrantRecord[] = [];
    grants.push(...await findMany.call(db, {
      model: 'filePermissions',
      where: [{ field: 'userId', operator: 'eq', value: ctx.principalId }],
      namespace,
    }) as FilePermissionGrantRecord[]);
    if (ctx.tenantId) {
      grants.push(...await findMany.call(db, {
        model: 'filePermissions',
        where: [{ field: 'tenantId', operator: 'eq', value: ctx.tenantId }],
        namespace,
      }) as FilePermissionGrantRecord[]);
    }

    const readable = new Set<string>();
    for (const grant of grants) {
      if (!grant?.canRead || isGrantExpired(grant.expiresAt)) continue;
      if (
        grant.userId === ctx.principalId ||
        (grant.tenantId && grant.tenantId === ctx.tenantId)
      ) {
        readable.add(grant.fileId);
      }
    }

    return readable;
  }

  async function canReadFile(
    file: FileRecord,
    ctx: FileProviderContext,
    readableGrantFileIds?: Set<string>
  ): Promise<boolean> {
    if (await authorizer.canRead(file, ctx)) {
      return true;
    }

    if (readableGrantFileIds?.has(file.fileId)) {
      return true;
    }

    return false;
  }

  /**
   * The store filters for the files the built-in read rules list for the
   * caller, one AND-only filter per rule so every adapter can run it and an
   * index can serve its order: public and (with a tenant) shared files of the
   * caller's tenant, the caller's own files in that tenant, and the files
   * named by their readable grants, at most `LIST_GRANT_CHUNK` IDs per filter.
   * A caller without a tenant matches files without one. A guest (no
   * principal, or the shared `anonymous` one) lists only the public files of
   * its tenant, with or without a tenant, and no grants.
   */
  function builtInListFilters(
    ctx: FileProviderContext,
    readableGrantFileIds: Set<string>,
  ): ListRule[] {
    const tenantId = ctx.tenantId || null;
    const tenant: WhereClause = { field: 'tenantId', operator: 'eq', value: tenantId };
    const filters: ListRule[] = [
      { where: [tenant, { field: 'visibility', operator: 'eq', value: 'public' }], grant: false },
    ];
    if (isAnonymousContext(ctx)) return filters;
    if (tenantId) filters.push({ where: [tenant, { field: 'visibility', operator: 'eq', value: 'shared' }], grant: false });
    filters.push({ where: [{ field: 'ownerId', operator: 'eq', value: ctx.principalId }, tenant], grant: false });
    const grantIds = [...readableGrantFileIds].sort();
    for (let i = 0; i < grantIds.length; i += LIST_GRANT_CHUNK) {
      filters.push({ where: [{ field: 'fileId', operator: 'in', value: grantIds.slice(i, i + LIST_GRANT_CHUNK) }], grant: true });
    }
    return filters;
  }

  /** The same rules as `builtInListFilters`, checked on a row the store returned. */
  function isListedByBuiltInRules(
    file: FileRecord,
    ctx: FileProviderContext,
    readableGrantFileIds: Set<string>,
  ): boolean {
    const guest = isAnonymousContext(ctx);
    if (!guest && readableGrantFileIds.has(file.fileId)) return true;
    const fileTenantId = file.tenantId || null;
    if (fileTenantId !== (ctx.tenantId || null)) return false;
    if (file.visibility === 'public') return true;
    if (guest) return false;
    if (file.visibility === 'shared' && fileTenantId) return true;
    return isFileOwner(file, ctx);
  }

  /**
   * Reads the stream's next batch of at most `batchSize` rows into its buffer,
   * in list order. Every read is bounded and served by a `(…, updatedAt,
   * fileId)` index without a sort: inside an `updatedAt` group it reads on by
   * the keyset (`updatedAt = t AND fileId > f`, ascending, past the cursor's
   * `skip`); past it, the newest older rows by a backward index scan
   * (`updatedAt < t`, both columns descending). Groups that read holds whole
   * are reversed into list order; the last one may continue past the read, so
   * it is read again from its start by the keyset.
   */
  async function readListBatch(stream: ListStream, batchSize: number): Promise<void> {
    const position = stream.position;
    if (position && stream.inGroup) {
      const skip = stream.skip;
      stream.skip = 0;
      const rows = await db.findMany<FileRecord>({
        model: 'files',
        where: [
          ...stream.where,
          { field: 'updatedAt', operator: 'eq', value: position.updatedAt },
          { field: 'fileId', operator: 'gt', value: position.fileId },
        ],
        orderBy: [{ field: 'fileId', direction: 'asc' }],
        limit: batchSize,
        ...(skip > 0 ? { offset: skip } : {}),
        namespace,
      });
      const last = rows[rows.length - 1];
      if (last && last.fileId === position.fileId) {
        // A store that ignored the keyset would return the same rows again.
        stream.done = true;
        return;
      }
      stream.buffer.push(...rows);
      if (last) stream.position = { updatedAt: position.updatedAt, fileId: last.fileId };
      if (rows.length < batchSize) stream.inGroup = false;
      return;
    }
    const rows = await db.findMany<FileRecord>({
      model: 'files',
      where: position
        ? [...stream.where, { field: 'updatedAt', operator: 'lt', value: position.updatedAt }]
        : stream.where,
      orderBy: [
        { field: 'updatedAt', direction: 'desc' },
        { field: 'fileId', direction: 'desc' },
      ],
      limit: batchSize,
      namespace,
    });
    if (position && rows.some((row) => compareUpdatedAt(row.updatedAt, position.updatedAt) <= 0)) {
      // A store that ignored the bound would return the same rows again.
      stream.done = true;
      return;
    }
    const cut = rows.length < batchSize ? undefined : rows[rows.length - 1].updatedAt;
    let group: FileRecord[] = [];
    for (const row of rows) {
      if (row.updatedAt === cut) break;
      if (group.length > 0 && row.updatedAt !== group[0].updatedAt) {
        stream.buffer.push(...group.reverse());
        group = [];
      }
      group.push(row);
    }
    stream.buffer.push(...group.reverse());
    if (cut === undefined) {
      stream.done = true;
    } else {
      stream.position = { updatedAt: cut, fileId: '' };
      stream.inGroup = true;
    }
  }

  /** Reads until the stream buffers `count` rows or has no more. */
  async function fillListStream(stream: ListStream, count: number, batchSize: number): Promise<void> {
    while (stream.buffer.length < count && !stream.done) {
      await readListBatch(stream, batchSize);
    }
  }

  /**
   * Whether the `updatedAt` group at the head of the stream has at most
   * `budget` rows. Reads ahead at most `budget + 1` rows of the group.
   */
  async function headGroupFits(stream: ListStream, budget: number, batchSize: number): Promise<boolean> {
    const updatedAt = stream.buffer[0].updatedAt;
    for (;;) {
      let size = 0;
      while (size < stream.buffer.length && stream.buffer[size].updatedAt === updatedAt) size += 1;
      if (size > budget) return false;
      if (size < stream.buffer.length || stream.done) return true;
      await readListBatch(stream, batchSize);
    }
  }

  /**
   * The position a list cursor names. A tuple cursor names itself; a legacy
   * cursor (a bare file ID) names that file, exactly, when the caller may list
   * it. Any other cursor, including one whose file ID could not be bound in a
   * store query, lists from the start, as before.
   */
  async function resolveListCursor(
    raw: string | undefined,
    canList: (file: FileRecord) => Promise<boolean>,
  ): Promise<ListCursor | null> {
    if (!raw) return null;
    const tuple = tryParseCursor(raw);
    if (tuple) return tuple;
    if (!isCursorFileId(raw)) return null;
    const anchor = await db.findOne<FileRecord>({
      model: 'files',
      where: [{ field: 'fileId', operator: 'eq', value: raw }],
      namespace,
    });
    // A store comparing file IDs case-insensitively may return another file.
    if (!anchor || anchor.fileId !== raw || !(await canList(anchor))) return null;
    return toListCursor({ updatedAt: anchor.updatedAt, fileId: anchor.fileId, skip: 0 });
  }

  /**
   * The file ID the store sorts first among `fileIds`, distinct IDs of rows
   * sharing one `updatedAt`: one `fileId in (…)` query ordered by file ID,
   * returning one row, per `LIST_GRANT_CHUNK` IDs (then one more among the
   * chunks' first IDs). Every stream reads and resumes its rows in the store's
   * file-ID order, so merging in that order keeps each stream's keyset right
   * under any collation.
   */
  async function storeFirstFileId(fileIds: string[]): Promise<string> {
    let pool = fileIds;
    while (pool.length > 1) {
      const firsts: string[] = [];
      for (let i = 0; i < pool.length; i += LIST_GRANT_CHUNK) {
        const chunk = pool.slice(i, i + LIST_GRANT_CHUNK);
        if (chunk.length === 1) {
          firsts.push(chunk[0]);
          continue;
        }
        const [first] = await db.findMany<Pick<FileRecord, 'fileId'>>({
          model: 'files',
          where: [{ field: 'fileId', operator: 'in', value: chunk }],
          select: ['fileId'],
          orderBy: [{ field: 'fileId', direction: 'asc' }],
          limit: 1,
          namespace,
        });
        // Rows deleted since they were read leave code-unit order to decide.
        firsts.push(first && chunk.includes(first.fileId)
          ? first.fileId
          : chunk.reduce((min, fileId) => (fileId < min ? fileId : min)));
      }
      pool = firsts;
    }
    return pool[0];
  }

  /**
   * The stream whose head lists first: the newest `updatedAt`, then the
   * store's file-ID order among the heads tied on it, settled in one query
   * (per `LIST_GRANT_CHUNK` tied heads) per merge step.
   */
  async function firstInListOrder(streams: ListStream[]): Promise<ListStream> {
    let newest = streams[0].buffer[0].updatedAt;
    for (const stream of streams) {
      if (compareUpdatedAt(stream.buffer[0].updatedAt, newest) < 0) newest = stream.buffer[0].updatedAt;
    }
    const tied = streams.filter((stream) => stream.buffer[0].updatedAt === newest);
    const fileIds = [...new Set(tied.map((stream) => stream.buffer[0].fileId))];
    if (fileIds.length === 1) return tied[0];
    const first = await storeFirstFileId(fileIds);
    return tied.find((stream) => stream.buffer[0].fileId === first) ?? tied[0];
  }

  /**
   * One page of the built-in rules: a merge of one stream per rule in list
   * order. The public, shared and own rules read a page (`limit + 1` rows) at
   * a time; a caller may hold many grants, so each grant chunk's stream reads
   * two rows first and twice as many each time its rows run out (never more
   * than the page still needs). A request so reads about a page per rule plus
   * two rows per grant chunk, and settles ties between rules in at most one
   * store query per listed row. Rows the store matched but the rules don't (a
   * store whose comparison is looser than FileFn's, such as a case-insensitive
   * collation) are skipped and the merge reads on. Past `listScanLimit`
   * skipped rows in a request, the page ends at the end of that row's
   * `updatedAt` group, with a cursor past the group, so a cursor never names a
   * row the caller can't list.
   */
  async function listBuiltIn(
    ctx: FileProviderContext,
    readableGrantFileIds: Set<string>,
    cursor: ListCursor | null,
    limit: number,
  ): Promise<{ files: FileRecord[]; nextCursor?: string }> {
    const pageRows = limit + 1;
    // `skip` belongs to a custom authorizer's single scan; the rules never set it.
    const streams = builtInListFilters(ctx, readableGrantFileIds).map((rule) => ({
      stream: listStream(rule.where, cursor, 0),
      batch: rule.grant ? Math.min(2, pageRows) : pageRows,
    }));
    const files: FileRecord[] = [];
    const seen = new Set<string>();
    let skipped = 0;
    let stopAfter: { updatedAt: string; cursor: string } | undefined;
    while (files.length <= limit) {
      const live: ListStream[] = [];
      for (const entry of streams) {
        const { stream } = entry;
        if (stream.buffer.length === 0 && !stream.done) {
          do {
            await readListBatch(stream, entry.batch);
          } while (stream.buffer.length === 0 && !stream.done);
          entry.batch = Math.max(2, Math.min(entry.batch * 2, pageRows - files.length));
        }
        if (stream.buffer.length > 0) live.push(stream);
      }
      if (live.length === 0) break;
      const next = await firstInListOrder(live);
      const file = next.buffer[0];
      if (stopAfter && file.updatedAt !== stopAfter.updatedAt) {
        return { files, nextCursor: stopAfter.cursor };
      }
      next.buffer.shift();
      if (seen.has(file.fileId)) continue;
      seen.add(file.fileId);
      if (isListedByBuiltInRules(file, ctx, readableGrantFileIds)) {
        files.push(file);
      } else if (++skipped >= listScanLimit && !stopAfter) {
        const past = cursorPastTimestamp(file.updatedAt);
        if (past) stopAfter = { updatedAt: file.updatedAt, cursor: past };
      }
    }
    return listPage(files, limit);
  }

  /**
   * One page for a custom authorizer: every file in list order, at most
   * `listScanLimit` `canRead` calls per request (checking a legacy cursor's
   * file is not a scanned row). Whole `updatedAt` groups are scanned when they
   * fit the budget left; the first group of a request is split when it is
   * larger. A short page's cursor names the last file listed or sits past the
   * last group scanned; inside a split group it names the last file listed
   * there (or the group start) with `skip`, the rows scanned after it. So a
   * cursor never names a file the caller can't read, and paging always moves
   * forward.
   */
  async function listWithAuthorizer(
    ctx: FileProviderContext,
    readableGrantFileIds: Set<string>,
    raw: string | undefined,
    limit: number,
  ): Promise<{ files: FileRecord[]; nextCursor?: string }> {
    const cursor = await resolveListCursor(raw, (file) => canReadFile(file, ctx, readableGrantFileIds));
    const batchSize = Math.min(listScanLimit, limit) + 1;
    const stream = listStream([], cursor);
    const readable: FileRecord[] = [];
    // Where the scan resumes without naming a denied file: after `fileId` in
    // the `updatedAt` group being scanned, past `skip` denied rows.
    let resume: ListPosition | null = cursor
      ? { updatedAt: cursor.bound, fileId: cursor.fileId, skip: cursor.skip }
      : null;
    let last: { file: FileRecord; readable: boolean } | undefined;
    let calls = 0;
    for (;;) {
      await fillListStream(stream, 1, batchSize);
      const head = stream.buffer[0];
      if (!head) return { files: readable };
      const startsGroup = head.updatedAt !== resume?.updatedAt;
      if (
        calls >= listScanLimit
        || (startsGroup && calls > 0 && !(await headGroupFits(stream, listScanLimit - calls, batchSize)))
      ) {
        return { files: readable, nextCursor: scanStopCursor(last, startsGroup, resume) };
      }
      if (startsGroup) resume = { updatedAt: head.updatedAt, fileId: '', skip: 0 };
      stream.buffer.shift();
      calls += 1;
      const allowed = await canReadFile(head, ctx, readableGrantFileIds);
      last = { file: head, readable: allowed };
      if (allowed) {
        resume = { ...positionOf(head), skip: 0 };
        readable.push(head);
        if (readable.length > limit) return listPage(readable, limit);
      } else {
        resume!.skip += 1;
      }
    }
  }

  /**
   * Where a scan stopped by `listScanLimit` resumes. Inside a group, at
   * `resume`; at a group boundary, after the last file scanned when it was
   * listed, otherwise past its whole `updatedAt` group (or at `resume` when
   * that timestamp is not a date).
   */
  function scanStopCursor(
    last: { file: FileRecord; readable: boolean } | undefined,
    groupFinished: boolean,
    resume: ListPosition | null,
  ): string | undefined {
    if (!resume) return undefined;
    if (last && groupFinished) {
      if (last.readable) return encodeCursor(positionOf(last.file));
      const past = cursorPastTimestamp(last.file.updatedAt);
      if (past) return past;
    }
    return encodeCursor(resume);
  }

  function listPage(files: FileRecord[], limit: number): { files: FileRecord[]; nextCursor?: string } {
    const page = files.slice(0, limit);
    const last = page[page.length - 1];
    return {
      files: page,
      nextCursor: files.length > limit && last ? encodeCursor(positionOf(last)) : undefined,
    };
  }

  /** Deletes one stored object; a storage error (the object may already be gone) reports false. */
  async function deleteObjectBestEffort(ref: string): Promise<boolean> {
    try {
      await storage.deleteObject(parseStorageRef(ref));
      return true;
    } catch {
      return false;
    }
  }

  async function getVersionChecked(fileId: string, versionId: string): Promise<FileVersionRecord> {
    const version = await db.findOne<FileVersionRecord>({
      model: 'fileVersions',
      where: [{ field: 'versionId', operator: 'eq', value: versionId }],
      namespace,
    });

    if (!version) {
      throw errors.notFound('Version');
    }

    if (version.fileId !== fileId) {
      throw errors.notFound('Version');
    }

    return version;
  }

  async function getArtifactDownloadUrl(
    file: Pick<FileRecord, 'policy' | 'fileId'>,
    artifact: FileArtifactRecord,
  ): Promise<{ url: string; headers?: Record<string, string> }> {
    const artifactStorageTarget = resolveArtifactStorageTarget(policies?.get(file.policy) ?? {});
    if (getStorageCapabilities(storage, artifactStorageTarget).signedDownloadUrls && storage.signDownloadUrl) {
      const result = await storage.signDownloadUrl({
        key: artifact.storageKey,
        target: artifactStorageTarget,
        expiresInSeconds: signedUrlTtlSeconds,
        ...signedDownloadConstraints(artifact.mimeType),
      });
      return { url: result.url, headers: result.headers };
    }

    return { url: `/proxy/files/${file.fileId}/artifacts/${artifact.artifactId}/download` };
  }

  function createPlaceholderDescriptor(input: {
    fileId: string;
    versionId: string;
    intent: RenderIntent;
    state: 'processing' | 'unsupported';
    mimeType: string;
    name: string;
    size: number;
    placeholderKind: RenderPlaceholderKind;
    warnings?: string[];
  }): RenderDescriptor {
    return {
      fileId: input.fileId,
      versionId: input.versionId,
      intent: input.intent,
      state: input.state,
      mimeType: input.mimeType,
      name: input.name,
      size: input.size,
      source: {
        mode: 'placeholder',
        placeholderKind: input.placeholderKind,
      },
      warnings: input.warnings,
    };
  }

  const importObject = createImportObject({
    db, storage, policies, quota, logger, namespace, databaseIdentity: config.databaseIdentity,
  });

  return {
    /**
     * Registers an object already in storage as a new file and version without
     * copying it, after a HEAD confirms it exists with the given size. A trusted
     * server-side API (no route, no authorization context): the caller decides
     * the owner. Idempotent per object; see `ImportObjectInput`.
     */
    importObject,

    async getFile(fileId: string, ctx: FileProviderContext, versionId?: string): Promise<FileReadResult> {
      const file = await db.findOne<FileRecord>({
        model: 'files',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      if (!file) {
        throw errors.notFound('File');
      }

      const readableGrantFileIds = await getReadableGrantFileIds(ctx);
      const canRead = await canReadFile(file, ctx, readableGrantFileIds);
      if (!canRead) {
        throw errors.forbidden();
      }

      if (!versionId) {
        return file;
      }

      const version = await getVersionChecked(fileId, versionId);

      return {
        ...file,
        currentVersionId: version.versionId,
        mimeType: version.mimeType,
        size: version.size,
        versionId: version.versionId,
        versionCreatedAt: version.createdAt,
        checksumSha256Base64: version.checksumSha256Base64,
        storageKey: version.storageKey,
      };
    },

    async listFiles(ctx: FileProviderContext, options: { cursor?: string; limit?: number } = {}): Promise<{
      files: FileRecord[];
      nextCursor?: string;
    }> {
      const requested = typeof options.limit === 'number' && Number.isFinite(options.limit)
        ? Math.floor(options.limit)
        : 20;
      const limit = Math.min(100, Math.max(1, requested));
      if (!usesBuiltInReadRules) {
        return listWithAuthorizer(ctx, await getReadableGrantFileIds(ctx), options.cursor, limit);
      }
      // The built-in rules list no granted file to a guest.
      const readableGrantFileIds = isAnonymousContext(ctx) ? new Set<string>() : await getReadableGrantFileIds(ctx);
      // The store selects what the built-in rules allow, a page per rule.
      const cursor = await resolveListCursor(
        options.cursor,
        async (file) => isListedByBuiltInRules(file, ctx, readableGrantFileIds),
      );
      return listBuiltIn(ctx, readableGrantFileIds, cursor, limit);
    },

    async getDownloadUrl(fileId: string, versionId: string | undefined, ctx: FileProviderContext): Promise<{
      url: string;
      headers?: Record<string, string>;
    }> {
      const file = await this.getFile(fileId, ctx);
      const targetVersionId = versionId || file.currentVersionId;
      const version = await getVersionChecked(fileId, targetVersionId);
      const storageTarget = resolveStorageTarget(policies?.get(file.policy) ?? {});

      if (getStorageCapabilities(storage, storageTarget).signedDownloadUrls && storage.signDownloadUrl) {
        const result = await storage.signDownloadUrl({
          key: version.storageKey,
          target: storageTarget,
          expiresInSeconds: signedUrlTtlSeconds,
          ...signedDownloadConstraints(version.mimeType),
        });
        return { url: result.url, headers: result.headers };
      }

      const proxyUrl = versionId
        ? `/proxy/files/${fileId}/versions/${versionId}/download`
        : `/proxy/files/${fileId}/download`;

      return { url: proxyUrl };
    },

    async getDownloadStream(fileId: string, versionId: string | undefined, ctx: FileProviderContext): Promise<{
      stream: ReadableStream;
      contentType: string;
      size: number;
      fileName: string;
    }> {
      const file = await this.getFile(fileId, ctx);
      const targetVersionId = versionId || file.currentVersionId;
      const version = await getVersionChecked(fileId, targetVersionId);
      const storageTarget = resolveStorageTarget(policies?.get(file.policy) ?? {});

      if (!storage.openDownloadStream) {
        throw new Error('Storage adapter does not support streaming');
      }

      const stream = await storage.openDownloadStream({ key: version.storageKey, target: storageTarget });
      return {
        stream: stream as unknown as ReadableStream,
        contentType: version.mimeType,
        size: version.size,
        fileName: file.name,
      };
    },

    async getRenderDescriptor(
      fileId: string,
      options: { intent: RenderIntent; versionId?: string },
      ctx: FileProviderContext,
    ): Promise<RenderDescriptor> {
      const file = await this.getFile(fileId, ctx);
      const versionId = options.versionId || file.currentVersionId;
      const version = await getVersionChecked(fileId, versionId);
      const artifacts = await db.findMany<FileArtifactRecord>({
        model: 'fileArtifacts',
        where: [
          { field: 'fileId', operator: 'eq', value: fileId },
          { field: 'versionId', operator: 'eq', value: versionId },
        ],
        namespace,
      });

      // Thumbnails and previews must render in the browser: only inline-safe
      // raster artifacts qualify, whatever their kind says.
      // A guest (no principal, or the shared 'anonymous' one) reads artifacts
      // of public files only, as the artifact routes do, so a descriptor never
      // names an artifact URL its proxy would refuse.
      const guestOnPrivate = (!ctx.principalId || ctx.principalId === 'anonymous') && file.visibility !== 'public';
      const previewArtifacts = (guestOnPrivate ? [] : artifacts).filter(
        (artifact) => contentTypeEssence(artifact.mimeType).startsWith('image/') && isInlineSafeContentType(artifact.mimeType),
      );

      const originalDescriptor = async (): Promise<RenderDescriptor> => {
        const original = await this.getDownloadUrl(fileId, versionId, ctx);
        return {
          fileId,
          versionId,
          intent: options.intent,
          state: 'ready',
          mimeType: version.mimeType,
          name: file.name,
          size: version.size,
          source: {
            mode: 'original',
            url: original.url,
            headers: original.headers,
          },
        };
      };

      const artifactDescriptor = async (artifact: FileArtifactRecord): Promise<RenderDescriptor> => {
        const resolved = await getArtifactDownloadUrl(file, artifact);
        return {
          fileId,
          versionId,
          intent: options.intent,
          state: 'ready',
          mimeType: artifact.mimeType,
          name: file.name,
          size: artifact.size ?? version.size,
          source: {
            mode: 'artifact',
            artifactId: artifact.artifactId,
            artifactKind: artifact.kind,
            url: resolved.url,
            headers: resolved.headers,
          },
        };
      };

      if (options.intent === 'full' || options.intent === 'download') {
        return originalDescriptor();
      }

      const placeholder = (
        state: 'unsupported' | 'processing',
        placeholderKind: RenderPlaceholderKind,
        warnings?: string[],
      ): RenderDescriptor =>
        createPlaceholderDescriptor({
          fileId,
          versionId,
          intent: options.intent,
          state,
          mimeType: version.mimeType,
          name: file.name,
          size: version.size,
          placeholderKind,
          ...(warnings ? { warnings } : {}),
        });
      // An image: its preview artifact, else the original when it renders
      // inline; SVG and other images served only as downloads get no preview.
      const imagePreview = (kinds: string[], unsupportedKind: 'generic-file' | 'unsupported-preview') => {
        const artifact = selectArtifactByKind(previewArtifacts, kinds);
        if (artifact) return artifactDescriptor(artifact);
        if (isInlineSafeContentType(version.mimeType)) return originalDescriptor();
        return placeholder('unsupported', unsupportedKind);
      };
      const pdfPreview = (kinds: string[]) => {
        const artifact = selectArtifactByKind(previewArtifacts, kinds);
        if (artifact) return artifactDescriptor(artifact);
        // A guest is never shown a private file's preview: not "processing",
        // which a UI would poll forever.
        if (guestOnPrivate) return placeholder('unsupported', 'generic-file');
        return placeholder('processing', 'pdf-processing', ['PDF preview artifact is not available yet.']);
      };

      if (options.intent === 'thumbnail') {
        if (isImageMimeType(version.mimeType)) return imagePreview(['thumbnail-small', 'thumbnail-medium'], 'generic-file');
        if (isPdfMimeType(version.mimeType)) return pdfPreview(['pdf-preview-page-1-small', 'pdf-preview-page-1-medium']);
        return placeholder('unsupported', 'generic-file');
      }

      if (isImageMimeType(version.mimeType)) return imagePreview(['thumbnail-large'], 'unsupported-preview');
      if (isPdfMimeType(version.mimeType)) return pdfPreview(['pdf-preview-page-1-large', 'pdf-preview-page-1-medium']);

      // Only media the browser may play from the original (it is otherwise
      // served as a download).
      if (isMediaPreviewMimeType(version.mimeType) && isInlineSafeContentType(version.mimeType)) {
        return originalDescriptor();
      }

      return placeholder('unsupported', 'unsupported-preview');
    },

    async deleteFile(fileId: string, ctx: FileProviderContext): Promise<void> {
      const file = await db.findOne<FileRecord>({
        model: 'files',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      if (!file) {
        throw errors.notFound('File');
      }

      const canDelete = await authorizer.canDelete(file, ctx);
      if (!canDelete) {
        throw errors.forbidden();
      }

      // A refused session may still have objects to delete; its row is that
      // record, so refused sessions are left to the expiry sweep, which finishes
      // the cleanup. A session a completion holds ('completing') or is
      // publishing may be writing the file and its versions: the delete waits
      // for it (409, retryable) and never touches it. Every other open session
      // is ended (aborted) first, with a write conditional on the status read
      // here, so one a completion claims meanwhile is never torn down: the
      // delete then gets 409 too.
      const openSessionsWhere: WhereClause[] = [
        { field: 'fileId', operator: 'eq', value: fileId },
        { field: 'status', operator: 'ne', value: 'completed' },
        { field: 'status', operator: 'ne', value: 'refused' },
        { field: 'status', operator: 'ne', value: 'completing' },
        { field: 'status', operator: 'ne', value: 'publishing' },
      ];
      const unfinishedSessions = await db.findMany<UploadSessionRecord>({
        model: 'uploadSessions',
        where: [
          { field: 'fileId', operator: 'eq', value: fileId },
          { field: 'status', operator: 'ne', value: 'completed' },
        ],
        namespace,
      });
      if (unfinishedSessions.some((session) => session.status === 'completing' || session.status === 'publishing')) {
        throw errors.uploadCompletionInProgress();
      }
      const pendingSessions: UploadSessionRecord[] = [];
      for (const session of unfinishedSessions) {
        if (session.status === 'refused') continue;
        const sessionWhere: WhereClause[] = [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }];
        let ended: unknown;
        try {
          ended = await db.update({
            model: 'uploadSessions',
            where: [...sessionWhere, { field: 'status', operator: 'eq', value: session.status }],
            data: { status: 'aborted' },
            namespace,
          });
        } catch {
          ended = undefined;
        }
        if (!ended) {
          const current = await db.findOne<UploadSessionRecord>({ model: 'uploadSessions', where: sessionWhere, namespace });
          if (current?.status === 'refused' || !current) continue;
          if (current.status !== 'aborted') throw errors.uploadCompletionInProgress();
        }
        pendingSessions.push(session);
      }

      // A completion call of a completed session may still be finishing its
      // publication (it overlapped the call that completed it) and create a
      // files or version row this delete removes. Each such call checks this
      // mark after creating a row, and removes the row again. Right before the
      // file row is deleted (below, after every other step of the delete), the
      // claim records the session for the expiry sweep, which removes a row
      // such a call left; a retry after a failed delete records every session
      // an earlier attempt marked too.
      const completedSessions = await db.findMany<UploadSessionRecord>({
        model: 'uploadSessions',
        where: [
          { field: 'fileId', operator: 'eq', value: fileId },
          { field: 'status', operator: 'eq', value: 'completed' },
        ],
        namespace,
      });
      const markedSessions: UploadSessionRecord[] = [];
      for (const session of completedSessions) {
        const publication = session.completionPublication;
        if (!publication || publication.fileDeletedAt) continue;
        markedSessions.push(session);
        if (publication.fileDeleted) continue;
        await db.update({
          model: 'uploadSessions',
          where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
          data: { completionPublication: { ...publication, fileDeleted: true } },
          namespace,
        });
      }

      // Read only now: no completion can publish a version of the file any
      // more (none is completing or publishing, and every open session ended).
      const versions = await db.findMany<FileVersionRecord>({
        model: 'fileVersions',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      for (const session of pendingSessions) {
        const sessionPolicy = policies?.get(session.policy) ?? {};
        const sessionStorageTarget = resolveStorageTarget(sessionPolicy);
        if (session.storageUploadId && storage.abortMultipartUpload) {
          try {
            await storage.abortMultipartUpload({
              key: session.storageKey,
              target: sessionStorageTarget,
              uploadId: session.storageUploadId,
            });
          } catch {
            // Best-effort abort for stale multipart uploads.
          }
        }

        const parts = await db.findMany<UploadPartRecord>({
          model: 'uploadParts',
          where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
          select: ['partNumber'],
          namespace,
        });

        if (session.uploadMode === 'proxy') {
          for (const part of parts) {
            try {
              await storage.deleteObject({ key: proxyPartKey(session.storageKey, part.partNumber), target: sessionStorageTarget });
            } catch {
              // Best-effort cleanup for proxy temp parts.
            }
          }
        }

        await db.deleteMany({
          model: 'uploadParts',
          where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
          namespace,
        });
      }

      await db.deleteMany({
        model: 'filePermissions',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      await db.deleteMany({
        model: 'fileShares',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      // Retry-safe order. Everything the version objects need (their refs, the
      // bytes they free and the refs other files hold) is read before the version
      // rows go, and the objects are removed and their quota released right after.
      // A failure in any later step leaves the artifact rows and the file row in
      // place, so a retry still finds and removes them.
      //
      // Versions go before artifacts are listed. A queued processing job checks
      // its version after writing, so an artifact it writes before the version
      // removal is in the list below, and one it writes later is removed by the job.
      const filePolicy = policies?.get(file.policy) ?? {};
      const fileStorageTarget = resolveStorageTarget(filePolicy);
      const artifactStorageTarget = resolveArtifactStorageTarget(filePolicy);
      const versionBytesByStorageRef = new Map<string, number>();
      for (const version of versions) {
        const ref = storageRef(fileStorageTarget, version.storageKey);
        const existing = versionBytesByStorageRef.get(ref) ?? 0;
        versionBytesByStorageRef.set(ref, Math.max(existing, version.size));
      }
      const versionRefsReferencedElsewhere = await findReferencedStorageRefs(
        { db, namespace, policies },
        new Set(versionBytesByStorageRef.keys()),
        { fileId },
      );

      await db.deleteMany({
        model: 'fileVersions',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      let totalBytesFreed = 0;
      for (const [ref, bytes] of versionBytesByStorageRef) {
        if (versionRefsReferencedElsewhere.has(ref)) {
          continue;
        }
        if (await deleteObjectBestEffort(ref)) {
          totalBytesFreed += bytes;
        }
      }

      if (quota && totalBytesFreed > 0) {
        await quota.recordUsage({
          // The reserved owner 'anonymous' is the provider's unset principal,
          // the account its uploads were charged to.
          principalId: file.ownerId && file.ownerId !== 'anonymous' ? file.ownerId : undefined,
          tenantId: file.tenantId ?? undefined,
          bytes: -totalBytesFreed,
        });
      }

      const artifacts = await db.findMany<FileArtifactRecord>({
        model: 'fileArtifacts',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      // A client object is deleted where its row recorded storing it; a
      // server artifact row's object is where reads find it, by policy. A
      // server object no row names any more is never deleted here, and its
      // record stays: its key is a processor's, which another file may publish
      // again between any reference check and a delete, so reclaiming it needs
      // coordination with publishers that file deletion does not have.
      const displacedServerObject = (artifact: FileArtifactRecord) =>
        artifact.kind === DISPLACED_OBJECT_KIND && artifactSourceOf(artifact) !== 'client';
      const refOf = (artifact: FileArtifactRecord) => storageRef(
        (artifactSourceOf(artifact) === 'client' ? recordedStorageTarget(artifact) : undefined) ?? artifactStorageTarget,
        artifact.storageKey,
      );
      const artifactStorageRefs = new Set<string>();
      for (const artifact of artifacts) {
        if (artifact.kind !== PROCESSING_RUN_KIND && !displacedServerObject(artifact)) {
          artifactStorageRefs.add(refOf(artifact));
        }
      }

      const artifactRefsReferencedElsewhere = await findReferencedStorageRefs(
        { db, namespace, policies },
        artifactStorageRefs,
        { fileId },
      );

      // A client object's key is its upload's alone, so the record of one
      // stays until `cleanupOrphanedArtifacts` confirms its delete, whatever
      // happens to the deletes below or to a concurrent upload's: each client
      // artifact row becomes such a record, and upload and displaced-object
      // records stay.
      const clientRowIds = artifacts
        .filter((artifact) => artifactSourceOf(artifact) === 'client' && !RECORD_KINDS.includes(artifact.kind))
        .map((artifact) => artifact.artifactId);
      if (clientRowIds.length > 0) {
        await db.updateMany({
          model: 'fileArtifacts',
          where: [{ field: 'artifactId', operator: 'in', value: clientRowIds }],
          data: { kind: DISPLACED_OBJECT_KIND },
          namespace,
        });
      }
      await db.deleteMany({
        model: 'fileArtifacts',
        where: [
          { field: 'fileId', operator: 'eq', value: fileId },
          { field: 'kind', operator: 'not_in', value: RECORD_KINDS },
        ],
        namespace,
      });
      await db.deleteMany({
        model: 'uploadSessions',
        where: openSessionsWhere,
        namespace,
      });

      for (const session of markedSessions) {
        await db.update({
          model: 'uploadSessions',
          where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
          data: {
            completionClaim: FILE_DELETED_CLAIM,
            completionPublication: { ...session.completionPublication, fileDeleted: true, fileDeletedAt: new Date().toISOString() },
          },
          namespace,
        });
      }
      await db.delete({
        model: 'files',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      for (const ref of artifactStorageRefs) {
        if (!artifactRefsReferencedElsewhere.has(ref)) {
          await deleteObjectBestEffort(ref);
        }
      }

      events.emit('file:deleted', createFileDeletedEvent({
        fileId,
        ownerId: file.ownerId,
        tenantId: file.tenantId || undefined,
      }, ctx.requestId));

      logger?.info('File deleted', {
        fileId,
        ownerId: file.ownerId,
        tenantId: file.tenantId,
        requestId: ctx.requestId,
      });
    },

    async listVersions(
      fileId: string,
      ctx: FileProviderContext,
      page?: { limit?: number; offset?: number },
    ): Promise<{ versions: FileVersionRecord[] }> {
      await this.getFile(fileId, ctx);

      const versions = await db.findMany<FileVersionRecord>({
        model: 'fileVersions',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        orderBy: [
          { field: 'createdAt', direction: 'desc' },
          { field: 'versionId', direction: 'desc' },
        ],
        limit: page?.limit,
        offset: page?.offset,
        namespace,
      });

      return { versions };
    },

    /** Whether the principal may read an existing file: the authorizer or a read grant. Missing files read as false. */
    async canReadFile(fileId: string, ctx: FileProviderContext): Promise<boolean> {
      const file = await db.findOne<FileRecord>({
        model: 'files',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });
      if (!file) {
        return false;
      }
      return canReadFile(file, ctx, await getReadableGrantFileIds(ctx));
    },

    async canWriteFile(fileId: string, ctx: FileProviderContext): Promise<boolean> {
      const file = await db.findOne<FileRecord>({
        model: 'files',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      if (!file) {
        return true;
      }

      return authorizer.canWrite(file, ctx);
    },

    async getVersion(fileId: string, versionId: string, ctx: FileProviderContext): Promise<FileVersionRecord & { fileId: string }> {
      await this.getFile(fileId, ctx);
      const version = await getVersionChecked(fileId, versionId);
      return { ...version, fileId };
    },

    async getDownloadUrlWithBinding(fileId: string, versionId: string, ctx: FileProviderContext): Promise<{
      url: string;
      headers?: Record<string, string>;
    }> {
      return this.getDownloadUrl(fileId, versionId, ctx);
    },
  };
}

export type FileService = ReturnType<typeof createFileService>;
